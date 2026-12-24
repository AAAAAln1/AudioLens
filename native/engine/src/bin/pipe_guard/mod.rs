mod addon;
mod security;

use security::{Attributes, Policy};
use std::fs::File;
use std::io::{Error, Result};
use std::os::windows::io::{AsRawHandle, FromRawHandle, RawHandle};
use std::ptr::null_mut;

const SLOTS: usize = 32;
const FIRST_INSTANCE: u32 = 0x80000;
const PIPE_REJECT_REMOTE_CLIENTS: u32 = 8;
const PIPE_NOWAIT: u32 = 1;
const PIPE_ACCESS_DUPLEX: u32 = 3;
const ERROR_PIPE_CONNECTED: i32 = 535;
const ERROR_PIPE_LISTENING: i32 = 536;
const ERROR_NO_DATA: i32 = 232;
const ERROR_BROKEN_PIPE: i32 = 109;
const ERROR_PIPE_NOT_CONNECTED: i32 = 233;

#[link(name = "kernel32")]
extern "system" {
    fn CreateNamedPipeW(
        name: *const u16,
        access: u32,
        mode: u32,
        max: u32,
        output: u32,
        input: u32,
        timeout: u32,
        attributes: *mut Attributes,
    ) -> RawHandle;
    fn ConnectNamedPipe(handle: RawHandle, overlapped: RawHandle) -> i32;
    fn DisconnectNamedPipe(handle: RawHandle) -> i32;
    fn ReadFile(handle: RawHandle, buf: *mut u8, size: u32, done: *mut u32, ov: RawHandle) -> i32;
    fn WriteFile(
        handle: RawHandle,
        buf: *const u8,
        size: u32,
        done: *mut u32,
        ov: RawHandle,
    ) -> i32;
}

fn valid(name: &str) -> bool {
    if name == r"\\.\pipe\AudioLens.Live.Ipc.v1" {
        return true;
    }
    let Some(id) = name.strip_prefix(r"\\.\pipe\AudioLens.Test.") else {
        return false;
    };
    matches!(id.len(), 16 | 32 | 36)
        && id.bytes().enumerate().all(|(i, b)| {
            if id.len() == 36 && matches!(i, 8 | 13 | 18 | 23) {
                b == b'-'
            } else {
                b.is_ascii_hexdigit()
            }
        })
}

struct Slot {
    pipe: File,
    connected: bool,
}

fn bind(name: &str) -> Result<Vec<Slot>> {
    if !valid(name) {
        return Err(Error::from_raw_os_error(5));
    }
    let wide: Vec<_> = name.encode_utf16().chain([0]).collect();
    let mut policy = Policy::current()?;
    let mut slots = Vec::with_capacity(SLOTS);
    for i in 0..SLOTS {
        // 首实例冲突绝不附着。任一后续实例无法取得，整组自动释放。
        let flags = if i == 0 { FIRST_INSTANCE } else { 0 };
        let raw = unsafe {
            CreateNamedPipeW(
                wide.as_ptr(),
                PIPE_ACCESS_DUPLEX | flags,
                PIPE_REJECT_REMOTE_CLIENTS | PIPE_NOWAIT,
                SLOTS as u32,
                65536,
                65536,
                50,
                &mut policy.attributes(),
            )
        };
        if raw as isize == -1 {
            return Err(Error::last_os_error());
        }
        let pipe = unsafe { File::from_raw_handle(raw) };
        policy.verify(raw)?;
        slots.push(Slot {
            pipe,
            connected: false,
        });
    }
    Ok(slots)
}

impl Slot {
    fn disconnect(&mut self) -> Result<i32> {
        self.connected = false;
        if unsafe { DisconnectNamedPipe(self.pipe.as_raw_handle()) } == 0 {
            let err = Error::last_os_error();
            if err.raw_os_error() != Some(ERROR_PIPE_NOT_CONNECTED) {
                return Err(err);
            }
        }
        Ok(2)
    }

    // 非阻塞字节管道。0 等待、1 新连接、2 已断开、3+n 收到 n 字节。
    fn poll(&mut self, data: &mut [u8]) -> Result<i32> {
        let h = self.pipe.as_raw_handle();
        if !self.connected {
            if unsafe { ConnectNamedPipe(h, null_mut()) } != 0 {
                return Ok(0);
            }
            let err = Error::last_os_error();
            return match err.raw_os_error() {
                Some(ERROR_PIPE_LISTENING) => Ok(0),
                Some(ERROR_PIPE_CONNECTED) => {
                    self.connected = true;
                    Ok(1)
                }
                Some(ERROR_NO_DATA) => self.disconnect(),
                _ => Err(err),
            };
        }
        let mut n = 0;
        if unsafe { ReadFile(h, data.as_mut_ptr(), data.len() as u32, &mut n, null_mut()) } != 0 {
            return Ok(3 + n as i32);
        }
        let err = Error::last_os_error();
        match err.raw_os_error() {
            Some(ERROR_NO_DATA) => Ok(0),
            Some(ERROR_BROKEN_PIPE | ERROR_PIPE_NOT_CONNECTED) => self.disconnect(),
            _ => Err(err),
        }
    }

    fn send(&mut self, data: &[u8]) -> Result<i32> {
        let mut n = 0;
        if self.connected
            && unsafe {
                WriteFile(
                    self.pipe.as_raw_handle(),
                    data.as_ptr(),
                    data.len() as u32,
                    &mut n,
                    null_mut(),
                )
            } != 0
        {
            return Ok(n as i32);
        }
        self.disconnect()?;
        Ok(-2)
    }
}

#[allow(dead_code)]
pub fn self_check() -> Result<()> {
    let id = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap()
        .as_nanos();
    let name = format!(r"\\.\pipe\AudioLens.Test.{id:032x}");
    let group = bind(&name)?;
    if bind(&name).is_ok() {
        return Err(Error::other("unexpected second listener"));
    }
    drop(group);
    bind(&name).map(drop)
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn only_product_names() {
        assert!(valid(r"\\.\pipe\AudioLens.Live.Ipc.v1"));
        assert!(!valid(r"\\host\pipe\AudioLens.Live.Ipc.v1"));
        assert!(!valid(r"\\.\pipe\AudioLens.Test.123456789012345\"));
        assert!(!valid("\\\\.\\pipe\\AudioLens.Live.Ipc.v1\0"));
    }
    #[test]
    fn exclusive_verified_and_reusable() {
        self_check().unwrap();
    }
}
