use serde::Deserialize;
use std::{
    fs::OpenOptions,
    io::{BufRead, BufReader, Read, Write},
    os::windows::{
        fs::OpenOptionsExt,
        io::{AsRawHandle, FromRawHandle, OwnedHandle},
    },
    ptr::null_mut,
    sync::mpsc,
    time::Duration,
};
use tauri::Url;
use windows_sys::Win32::{
    Foundation::HANDLE,
    NetworkManagement::IpHelper::{
        GetExtendedTcpTable, MIB_TCPROW_OWNER_PID, TCP_TABLE_OWNER_PID_LISTENER,
    },
    Networking::WinSock::AF_INET,
    Security::{EqualSid, GetTokenInformation, TokenUser, TOKEN_QUERY, TOKEN_USER},
    System::{
        Pipes::GetNamedPipeServerProcessId,
        Threading::{
            GetCurrentProcess, OpenProcess, OpenProcessToken, PROCESS_QUERY_LIMITED_INFORMATION,
        },
    },
};

const PIPE: &str = r"\\.\pipe\AudioLens.Live.Ipc.v1";

#[derive(Deserialize)]
struct Reply {
    id: String,
    ok: bool,
    data: Hello,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Hello {
    host: String,
    protocol: u32,
    host_pid: u32,
    engine_pid: Option<u32>,
    origin: String,
}

#[derive(Clone, Debug)]
pub struct Host {
    pub url: Url,
    pub pid: u32,
    pub engine: Option<u32>,
}

/// 关闭或隐藏窗口前核对后台是否仍在运行。未知结果必须由用户决定，不能静默收起。
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Activity {
    Idle,
    Active,
    Unknown,
}

impl Activity {
    pub fn needs_confirmation(self) -> bool {
        !matches!(self, Self::Idle)
    }
}

#[derive(Deserialize)]
struct StatusReply {
    id: String,
    ok: bool,
    active: Option<bool>,
    #[serde(rename = "serverPid")]
    server_pid: Option<u32>,
    #[serde(rename = "enginePid")]
    engine_pid: Option<u32>,
    snapshot: Option<SnapshotSummary>,
}

#[derive(Deserialize)]
struct SnapshotSummary {
    mode: Option<String>,
    recording: Option<String>,
    playback: Option<serde_json::Value>,
}

fn recording_active(recording: Option<&str>) -> bool {
    !matches!(recording, None | Some("off" | "recoverable"))
}

// 仅根据宿主发布的真实状态决定是否需要后台确认。静音空图不算活跃音频。
fn classify_status(line: &[u8], expected_id: &str, expected_pid: u32) -> Activity {
    let Ok(reply) = serde_json::from_slice::<StatusReply>(line) else {
        return Activity::Unknown;
    };
    if !reply.ok || reply.id != expected_id || reply.server_pid != Some(expected_pid) {
        return Activity::Unknown;
    }
    match (reply.active, reply.engine_pid, reply.snapshot) {
        (Some(false), None, None) => Activity::Idle,
        (Some(true), Some(_), Some(snapshot)) => {
            let recording = recording_active(snapshot.recording.as_deref());
            if snapshot.mode.as_deref() == Some("silence")
                && !recording
                && snapshot.playback.is_none()
            {
                Activity::Idle
            } else {
                Activity::Active
            }
        }
        _ => Activity::Unknown,
    }
}

impl Host {
    pub fn activity(&self) -> Activity {
        let pid = self.pid;
        let (tx, rx) = mpsc::sync_channel(1);
        std::thread::spawn(move || {
            let _ = tx.send(activity_on_pipe(pid));
        });
        rx.recv_timeout(Duration::from_millis(1500))
            .unwrap_or(Activity::Unknown)
    }

    fn parse(line: &[u8], pid: u32) -> Option<Self> {
        let reply: Reply = serde_json::from_slice(line).ok()?;
        let data = reply.data;
        if !reply.ok
            || reply.id != "desktop"
            || data.protocol != 1
            || data.host != "AudioLens Live"
            || pid == 0
            || data.host_pid != pid
        {
            return None;
        }
        // 只接受 N 原样发布的规范源，拒绝用户信息、别名、路径、查询串和隐式端口。
        let port: u16 = data
            .origin
            .strip_prefix("http://127.0.0.1:")?
            .parse()
            .ok()?;
        if port == 0 || data.origin != format!("http://127.0.0.1:{port}") {
            return None;
        }
        Some(Self {
            url: data.origin.parse().ok()?,
            pid,
            engine: data.engine_pid,
        })
    }

    pub fn allows(&self, url: &Url) -> bool {
        url.origin() == self.url.origin()
            && url.username().is_empty()
            && url.password().is_none()
            && matches!(url.path(), "/" | "/index.html")
            && url.query().is_none()
    }

    pub fn owns_listener(&self) -> bool {
        // DWORD 数组保证表头和 IPv4 行对齐。先查询容量，表变化导致读取失败时拒绝导航。
        let mut size = 0;
        let query = |ptr, len: &mut u32| unsafe {
            GetExtendedTcpTable(ptr, len, 0, AF_INET as u32, TCP_TABLE_OWNER_PID_LISTENER, 0)
        };
        query(null_mut(), &mut size);
        if !(4..=16_777_216).contains(&size) {
            return false;
        }
        let mut table = vec![0u32; size.div_ceil(4) as usize];
        if query(table.as_mut_ptr().cast(), &mut size) != 0 {
            return false;
        }
        // 表头后的连续 DWORD 均为无符号整数字段。
        let (_, rows, _) = unsafe { table[1..].align_to::<MIB_TCPROW_OWNER_PID>() };
        rows.iter().take(table[0] as usize).any(|row| {
            row.dwOwningPid == self.pid
                && row.dwLocalAddr.to_ne_bytes() == [127, 0, 0, 1]
                && Some(u16::from_be(row.dwLocalPort as u16)) == self.url.port_or_known_default()
        })
    }
}

fn user_info(process: HANDLE) -> Option<Vec<usize>> {
    let mut token = null_mut();
    // 只比较进程用户 SID，不读取任何网页或模型凭据。
    unsafe {
        if OpenProcessToken(process, TOKEN_QUERY, &mut token) == 0 {
            return None;
        }
        let token = OwnedHandle::from_raw_handle(token);
        let mut buf = vec![0usize; 128];
        let mut len = 0;
        (GetTokenInformation(
            token.as_raw_handle(),
            TokenUser,
            buf.as_mut_ptr().cast(),
            std::mem::size_of_val(&buf[..]) as u32,
            &mut len,
        ) != 0)
            .then_some(buf)
    }
}

fn same_user(pid: u32) -> Option<()> {
    unsafe {
        let process = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, pid);
        if process.is_null() {
            return None;
        }
        let process = OwnedHandle::from_raw_handle(process);
        let other = user_info(process.as_raw_handle())?;
        let own = user_info(GetCurrentProcess())?;
        // 两个 TOKEN_USER 中的 SID 指针仅在各自缓冲区存活时有效。
        let sid = |buf: &[usize]| (*buf.as_ptr().cast::<TOKEN_USER>()).User.Sid;
        (EqualSid(sid(&own), sid(&other)) != 0).then_some(())
    }
}

fn hello() -> Option<Host> {
    // SECURITY_SQOS_PRESENT | SECURITY_IDENTIFICATION，管道服务端不能模拟调用者。
    let mut file = OpenOptions::new()
        .read(true)
        .write(true)
        .security_qos_flags(0x10000)
        .open(PIPE)
        .ok()?;
    let mut pid = 0;
    if unsafe { GetNamedPipeServerProcessId(file.as_raw_handle(), &mut pid) } == 0 {
        return None;
    }
    same_user(pid)?;
    file.write_all(b"{\"id\":\"desktop\",\"op\":\"hello\"}\n")
        .ok()?;
    let mut line = Vec::new();
    BufReader::new(file)
        .take(4096)
        .read_until(b'\n', &mut line)
        .ok()?;
    if line.last() != Some(&b'\n') {
        return None;
    }
    Host::parse(&line, pid).filter(Host::owns_listener)
}

pub fn discover() -> Option<Host> {
    let (tx, rx) = mpsc::sync_channel(1);
    std::thread::spawn(move || {
        let _ = tx.send(hello());
    });
    rx.recv_timeout(Duration::from_secs(2)).ok().flatten()
}

fn activity_on_pipe(expected_pid: u32) -> Activity {
    let response = (|| {
        let mut file = OpenOptions::new()
            .read(true)
            .write(true)
            .security_qos_flags(0x10000)
            .open(PIPE)
            .ok()?;
        let mut pid = 0;
        if unsafe { GetNamedPipeServerProcessId(file.as_raw_handle(), &mut pid) } == 0
            || pid != expected_pid
            || same_user(pid).is_none()
        {
            return None;
        }
        file.write_all(b"{\"id\":\"desktop-activity\",\"op\":\"status\"}\n")
            .ok()?;
        let mut line = Vec::new();
        // 状态包含诊断，但最多读取与管道单条消息上限相当的字节并校验完整换行。
        BufReader::new(file)
            .take(65537)
            .read_until(b'\n', &mut line)
            .ok()?;
        (line.last() == Some(&b'\n')).then_some(line)
    })();
    response
        .map(|line| classify_status(&line, "desktop-activity", expected_pid))
        .unwrap_or(Activity::Unknown)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn parse(origin: &str, pid: u32) -> Option<Host> {
        let reply = serde_json::json!({"id":"desktop", "ok":true, "data":{
            "protocol":1,"host":"AudioLens Live","hostPid":42,"origin":origin
        }});
        Host::parse(&serde_json::to_vec(&reply).unwrap(), pid)
    }

    #[test]
    fn exact_source_and_process() {
        assert!(parse("http://127.0.0.1:5286", 43).is_none());
        for s in [
            "localhost:5286",
            "127.1:5286",
            "127.0.0.1:0",
            "127.0.0.1:05286",
            "127.0.0.1:5286/",
            "127.0.0.1:5286?x",
            "127.0.0.1:5286@localhost:5286",
        ] {
            assert!(parse(&format!("http://{s}"), 42).is_none());
        }
    }

    #[test]
    fn close_confirmation_follows_verified_activity() {
        let status = |value: serde_json::Value| serde_json::to_vec(&value).unwrap();
        let idle = status(serde_json::json!({
            "id": "desktop-activity", "ok": true, "active": false,
            "serverPid": 42, "enginePid": null
        }));
        assert_eq!(
            classify_status(&idle, "desktop-activity", 42),
            Activity::Idle
        );
        assert!(!Activity::Idle.needs_confirmation());
        let silent = status(serde_json::json!({
            "id": "desktop-activity", "ok": true, "active": true,
            "serverPid": 42, "enginePid": 77,
            "snapshot": {"mode": "silence", "recording": "off", "state": "running"}
        }));
        assert_eq!(
            classify_status(&silent, "desktop-activity", 42),
            Activity::Idle
        );
        for snapshot in [
            serde_json::json!({"mode": "loopback", "recording": "off"}),
            serde_json::json!({"mode": "monitor", "recording": "active"}),
            serde_json::json!({"mode": "playback", "recording": "off"}),
            serde_json::json!({"mode": "silence", "recording": "active"}),
            serde_json::json!({"mode": "silence", "recording": "off", "playback": {"state": "playing"}}),
        ] {
            let active = status(serde_json::json!({
                "id": "desktop-activity", "ok": true, "active": true,
                "serverPid": 42, "enginePid": 77, "snapshot": snapshot
            }));
            assert_eq!(
                classify_status(&active, "desktop-activity", 42),
                Activity::Active
            );
            assert!(Activity::Active.needs_confirmation());
        }
        for bad in [
            serde_json::json!({"id": "other", "ok": true, "active": false, "serverPid": 42}),
            serde_json::json!({"id": "desktop-activity", "ok": false, "active": false, "serverPid": 42}),
            serde_json::json!({"id": "desktop-activity", "ok": true, "serverPid": 42}),
            serde_json::json!({"id": "desktop-activity", "ok": true, "active": false, "serverPid": 43}),
            serde_json::json!({"id": "desktop-activity", "ok": true, "active": false, "enginePid": 77, "serverPid": 42}),
            serde_json::json!({"id": "desktop-activity", "ok": true, "active": true, "serverPid": 42}),
            serde_json::json!({"id": "desktop-activity", "ok": true, "active": true, "enginePid": 77, "serverPid": 42}),
        ] {
            assert_eq!(
                classify_status(&status(bad), "desktop-activity", 42),
                Activity::Unknown
            );
            assert!(Activity::Unknown.needs_confirmation());
        }
        assert_eq!(
            classify_status(b"{", "desktop-activity", 42),
            Activity::Unknown
        );
    }

    #[test]
    fn navigation_is_bound_to_page() {
        let host = parse("http://127.0.0.1:5286", 42).unwrap();
        assert!(host.allows(&host.url.join("/#live").unwrap()));
        for s in [
            "/api/live/v1/devices",
            "//127.0.0.1:5287",
            "//user@127.0.0.1:5286",
            "file:///x",
            "https://example.org",
            "?url=x",
        ] {
            assert!(!host.allows(&host.url.join(s).unwrap()));
        }
    }
}
