use super::Result;
use serde::Deserialize;
use std::ffi::{c_void, OsString};
use std::fs::{File, OpenOptions};
use std::io::{self, Read, Write};
use std::os::windows::ffi::OsStringExt;
use std::os::windows::fs::OpenOptionsExt;
use std::os::windows::io::{AsRawHandle, FromRawHandle, OwnedHandle};
use std::path::{Path, PathBuf};
use std::sync::mpsc;
use std::time::{Duration, Instant};
use windows::core::{w, PWSTR};
use windows::Win32::Foundation::{HANDLE, WAIT_ABANDONED, WAIT_OBJECT_0, WAIT_TIMEOUT};
use windows::Win32::Security::{EqualSid, GetTokenInformation, TokenUser, TOKEN_QUERY, TOKEN_USER};
use windows::Win32::System::Threading::{
    CreateMutexW, GetCurrentProcess, OpenProcess, OpenProcessToken, QueryFullProcessImageNameW,
    ReleaseMutex, WaitForSingleObject, PROCESS_NAME_WIN32, PROCESS_QUERY_LIMITED_INFORMATION,
};

pub(super) const PIPE: &str = r"\\.\pipe\AudioLens.Live.Ipc.v1";

pub(super) fn test_pipe(id: &str) -> Result<String> {
    if id.len() != 32 || !id.bytes().all(|b| b.is_ascii_hexdigit()) {
        return Err("隔离管道标识无效".into());
    }
    Ok(format!(r"\\.\pipe\AudioLens.Test.{id}"))
}

#[link(name = "kernel32")]
extern "system" {
    fn GetNamedPipeServerProcessId(pipe: *mut c_void, pid: *mut u32) -> i32;
    fn PeekNamedPipe(
        pipe: *mut c_void,
        buffer: *mut c_void,
        size: u32,
        read: *mut u32,
        available: *mut u32,
        left: *mut u32,
    ) -> i32;
}

#[link(name = "iphlpapi")]
extern "system" {
    fn GetExtendedTcpTable(
        table: *mut c_void,
        size: *mut u32,
        sort: i32,
        family: u32,
        class: u32,
        reserved: u32,
    ) -> u32;
}

#[link(name = "shell32")]
extern "system" {
    fn ShellExecuteW(
        hwnd: *mut c_void,
        op: *const u16,
        file: *const u16,
        args: *const u16,
        dir: *const u16,
        show: i32,
    ) -> isize;
}

pub fn browse(origin: &str) -> Result<()> {
    let url: Vec<_> = format!("{origin}/\0").encode_utf16().collect();
    let code = unsafe {
        ShellExecuteW(
            std::ptr::null_mut(),
            w!("open").as_ptr(),
            url.as_ptr(),
            std::ptr::null(),
            std::ptr::null(),
            1,
        )
    };
    if code <= 32 {
        return Err(format!("浏览器打开失败 ({code})，请手动访问 {origin}/").into());
    }
    Ok(())
}

pub struct Guard {
    handle: OwnedHandle,
    primary: bool,
}

impl Guard {
    pub fn acquire() -> Result<Self> {
        // 双击竞态覆盖到宿主退出。次实例只等 hello，不启动第二个宿主。
        unsafe {
            let mutex = CreateMutexW(None, false, w!("Local\\AudioLens.Live.Launcher.v1"))?;
            let handle = OwnedHandle::from_raw_handle(mutex.0);
            let primary = match WaitForSingleObject(mutex, 0) {
                WAIT_OBJECT_0 | WAIT_ABANDONED => true,
                WAIT_TIMEOUT => false,
                _ => return Err(io::Error::last_os_error().into()),
            };
            Ok(Self { handle, primary })
        }
    }

    pub fn is_primary(&self) -> bool {
        self.primary
    }
}

impl Drop for Guard {
    fn drop(&mut self) {
        if self.primary {
            unsafe {
                let _ = ReleaseMutex(HANDLE(self.handle.as_raw_handle()));
            }
        }
    }
}

// TOKEN_USER 内的 SID 指向调用方的缓冲区。以 usize 对齐并保留到比较结束。
fn user(process: HANDLE) -> Result<Box<[usize; 128]>> {
    let mut data = Box::new([0usize; 128]);
    let mut token = HANDLE::default();
    unsafe {
        OpenProcessToken(process, TOKEN_QUERY, &mut token)?;
        let _token = OwnedHandle::from_raw_handle(token.0);
        let mut bytes = 0;
        GetTokenInformation(
            token,
            TokenUser,
            Some(data.as_mut_ptr().cast()),
            std::mem::size_of_val(&*data) as u32,
            &mut bytes,
        )?;
    }
    Ok(data)
}

fn verify_peer(pipe: &File, root: &Path) -> Result<u32> {
    let mut pid = 0;
    let mut image = vec![0u16; 32768];
    let mut length = image.len() as u32;
    unsafe {
        if GetNamedPipeServerProcessId(pipe.as_raw_handle(), &mut pid) == 0 {
            return Err(io::Error::last_os_error().into());
        }
        let process = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, false, pid)?;
        let _process = OwnedHandle::from_raw_handle(process.0);
        let local = user(GetCurrentProcess())?;
        let peer = user(process)?;
        EqualSid(
            (*local.as_ptr().cast::<TOKEN_USER>()).User.Sid,
            (*peer.as_ptr().cast::<TOKEN_USER>()).User.Sid,
        )?;
        QueryFullProcessImageNameW(
            process,
            PROCESS_NAME_WIN32,
            PWSTR(image.as_mut_ptr()),
            &mut length,
        )?;
    }
    let path = PathBuf::from(OsString::from_wide(&image[..length as usize]));
    if path.canonicalize()? != root.join("node.exe").canonicalize()? {
        return Err("控制管道由其他发行目录或程序占用，请先核实已有实例".into());
    }
    Ok(pid)
}

fn owns_listener(pid: u32, port: u16) -> Result<bool> {
    // AF_INET + TCP_TABLE_OWNER_PID_LISTENER。首 DWORD 为行数，每行 6 个 DWORD。
    let mut bytes = 4096u32;
    for _ in 0..4 {
        if bytes > 4 * 1024 * 1024 {
            break;
        }
        let mut table = vec![0u32; (bytes as usize).div_ceil(4)];
        let status =
            unsafe { GetExtendedTcpTable(table.as_mut_ptr().cast(), &mut bytes, 0, 2, 3, 0) };
        match status {
            122 => continue,
            0 => {
                return Ok(table[1..]
                    .chunks_exact(6)
                    .take(table[0] as usize)
                    .any(|row| {
                        row[1].to_ne_bytes() == [127, 0, 0, 1]
                            && u16::from_be(row[2] as u16) == port
                            && row[5] == pid
                    }))
            }
            code => return Err(io::Error::from_raw_os_error(code as i32).into()),
        }
    }
    Err("无法核实本机网页监听进程".into())
}

#[derive(Deserialize)]
struct Reply {
    id: String,
    ok: bool,
    data: Hello,
}

#[derive(Deserialize)]
struct Hello {
    protocol: u32,
    host: String,
    #[serde(rename = "hostPid")]
    pid: u32,
    origin: String,
}

pub(super) fn connect(name: &str) -> io::Result<File> {
    // SECURITY_SQOS_PRESENT | SECURITY_ANONYMOUS，禁止服务端借用启动器身份。
    OpenOptions::new()
        .read(true)
        .write(true)
        .security_qos_flags(0x00100000)
        .open(name)
}

pub(super) fn checked(root: &Path, name: &str, expected: u32) -> Result<File> {
    let pipe = connect(name)?;
    if verify_peer(&pipe, root)? != expected {
        return Err("管道已切换到其他进程".into());
    }
    Ok(pipe)
}

pub(super) fn read_line(pipe: &mut File, limit: usize, timeout: Duration) -> Result<Vec<u8>> {
    use std::ptr::null_mut;
    let deadline = Instant::now() + timeout;
    let mut line = Vec::new();
    let mut buf = [0; 8192];
    // 单一读者，只读已到达的字节，避免宿主卡住后累积阻塞线程。
    while Instant::now() < deadline {
        let mut available = 0;
        if unsafe {
            PeekNamedPipe(
                pipe.as_raw_handle(),
                null_mut(),
                0,
                null_mut(),
                &mut available,
                null_mut(),
            )
        } == 0
        {
            return Err(io::Error::last_os_error().into());
        }
        if available == 0 {
            std::thread::sleep(Duration::from_millis(2));
            continue;
        }
        let size = buf.len().min(available as usize);
        let read = pipe.read(&mut buf[..size])?;
        if read == 0 || line.len() + read > limit {
            return Err("本机控制应答过长或不完整".into());
        }
        line.extend_from_slice(&buf[..read]);
        if buf[..read].contains(&b'\n') {
            return Ok(line);
        }
    }
    Err("本机控制应答超时".into())
}

pub(super) fn hello(mut pipe: File, root: &Path) -> Result<String> {
    let pid = verify_peer(&pipe, root)?;
    pipe.write_all(b"{\"id\":\"launcher\",\"op\":\"hello\"}\n")?;
    let line = read_line(&mut pipe, 4096, Duration::from_secs(2))?;
    let reply: Reply = serde_json::from_slice(&line)?;
    let data = reply.data;
    if !reply.ok
        || reply.id != "launcher"
        || data.protocol != 1
        || data.host != "AudioLens Live"
        || data.pid != pid
    {
        return Err("本机控制应答身份不符".into());
    }
    let port = (5286..=5292)
        .find(|port| data.origin == format!("http://127.0.0.1:{port}"))
        .ok_or("本机网页地址不合法")?;
    if !owns_listener(pid, port)? {
        return Err("网页与控制管道进程不一致".into());
    }
    Ok(data.origin)
}

pub fn discover(root: &Path, primary: bool, name: &str) -> Result<Option<String>> {
    let deadline = Instant::now() + Duration::from_secs(12);
    loop {
        match connect(name) {
            Ok(pipe) => {
                let (tx, rx) = mpsc::channel();
                let root = root.to_owned();
                std::thread::spawn(move || {
                    let _ = tx.send(hello(pipe, &root));
                });
                return rx
                    .recv_timeout(Duration::from_secs(3))
                    .map_err(|_| "本机控制应答超时")?
                    .map(Some);
            }
            Err(e) if e.raw_os_error() == Some(2) && primary => return Ok(None),
            Err(e) if matches!(e.raw_os_error(), Some(2 | 231)) => {
                if Instant::now() >= deadline {
                    return Err("已有实例尚未就绪，请检查托盘状态后重试".into());
                }
                std::thread::sleep(Duration::from_millis(80));
            }
            Err(e) => return Err(e.into()),
        }
    }
}
