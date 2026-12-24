//! 当前用户专属命名管道客户端。每个请求独立 id，事件与响应按 JSON 行分帧。
use crate::args::Options;
use crate::error::{from_code, CliError, CliResult};
use serde_json::{json, Value};
use std::fs::OpenOptions;
use std::io::{BufRead, BufReader, Read, Write};
use std::sync::mpsc::{sync_channel, Receiver, RecvTimeoutError};
use std::time::{Duration, Instant};

pub fn incomplete() -> CliError {
    from_code("INCOMPLETE_SESSION", None)
}
fn timeout() -> CliError {
    from_code("TIMEOUT", None)
}
fn disconnected() -> CliError {
    from_code("DEVICE_LOST", None)
}

pub fn frame(v: &Value) -> CliResult<u64> {
    let text = v.as_str().ok_or_else(incomplete)?;
    let n = text.parse::<u64>().map_err(|_| incomplete())?;
    if text != n.to_string() {
        return Err(incomplete());
    }
    Ok(n)
}

type Replies = Receiver<CliResult<Value>>;

// Windows 同步管道的复制句柄会串行化读写。在同一工作线程先写后读，
// 主线程对连接、写入、分片读取共用截止时间，慢订阅者只占有界队列。
fn start(pipe: String, mut line: Vec<u8>, watch: bool, deadline: Instant) -> CliResult<Replies> {
    if line.len() > 65536 {
        return Err(from_code("INVALID_PARAM", Some("请求过长")));
    }
    line.push(b'\n');
    let (tx, rx) = sync_channel(16);
    std::thread::Builder::new()
        .spawn(move || {
            let exchange = || -> CliResult<()> {
                let mut file = OpenOptions::new()
                    .read(true)
                    .write(true)
                    .open(pipe)
                    .map_err(|e| {
                        if e.kind() == std::io::ErrorKind::PermissionDenied {
                            from_code("PERMISSION_DENIED", None)
                        } else {
                            disconnected()
                        }
                    })?;
                if Instant::now() >= deadline {
                    return Err(timeout());
                }
                file.write_all(&line).map_err(|_| disconnected())?;
                let mut reader = BufReader::new(file);
                loop {
                    let mut bytes = Vec::new();
                    let n = reader
                        .by_ref()
                        .take(262145)
                        .read_until(b'\n', &mut bytes)
                        .map_err(|_| disconnected())?;
                    if n == 0 {
                        return Err(disconnected());
                    }
                    if n > 262144 || bytes.last() != Some(&b'\n') {
                        return Err(incomplete());
                    }
                    let msg: Value = serde_json::from_slice(&bytes).map_err(|_| incomplete())?;
                    let done = !watch && msg.get("event").is_none();
                    if tx.send(Ok(msg)).is_err() || done {
                        return Ok(());
                    }
                }
            };
            if let Err(e) = exchange() {
                let _ = tx.send(Err(e));
            }
        })
        .map_err(|_| from_code("INTERNAL", None))?;
    Ok(rx)
}

fn read(rx: &Replies, deadline: Instant) -> CliResult<Value> {
    let wait = deadline
        .checked_duration_since(Instant::now())
        .ok_or_else(timeout)?;
    rx.recv_timeout(wait).map_err(|e| match e {
        RecvTimeoutError::Timeout => timeout(),
        RecvTimeoutError::Disconnected => disconnected(),
    })?
}

pub struct IpcClient<'a> {
    opts: &'a Options,
    serial: u64,
}

impl<'a> IpcClient<'a> {
    pub fn new(opts: &'a Options) -> Self {
        Self { opts, serial: 0 }
    }

    // 仅传输中断可重试。服务端明确拒绝、冲突及格式异常均直接返回。
    fn request(
        &mut self,
        op: &str,
        mut fields: Value,
        limit: Option<Instant>,
    ) -> CliResult<(Value, Replies)> {
        let retryable = matches!(
            op,
            "capabilities" | "devices" | "status" | "diagnose" | "route" | "watch" | "command"
        );
        let retries = if retryable { self.opts.retries } else { 0 };
        fields["op"] = json!(op);
        for attempt in 0..=retries {
            self.serial += 1;
            fields["id"] = json!(format!("cli_{}", self.serial));
            let end = Instant::now() + self.opts.timeout();
            let deadline = limit.map_or(end, |d| d.min(end));
            let line = serde_json::to_vec(&fields).map_err(|_| incomplete())?;
            let rx = start(self.opts.pipe.clone(), line, op == "watch", deadline)?;
            let response = loop {
                match read(&rx, deadline) {
                    Ok(msg) if msg.get("event").is_some() => continue,
                    Ok(msg) => break Some(msg),
                    Err(e)
                        if attempt < retries
                            && matches!(e.code, "DEVICE_LOST" | "TIMEOUT")
                            && limit.is_none_or(|d| Instant::now() < d) =>
                    {
                        break None
                    }
                    Err(e) => return Err(e),
                }
            };
            let Some(msg) = response else { continue };
            if msg["id"] != fields["id"] {
                return Err(incomplete());
            }
            if msg["ok"] == false {
                return Err(from_code(
                    msg["error"]["code"].as_str().unwrap_or("INTERNAL"),
                    None,
                ));
            }
            if msg["ok"] != true
                || !(msg["data"].is_object() || (op == "devices" && msg["data"].is_array()))
            {
                return Err(incomplete());
            }
            let data = &msg["data"];
            if data["status"] == "rejected" {
                return Err(from_code(
                    data["reasonCode"].as_str().unwrap_or("INCOMPLETE_SESSION"),
                    None,
                ));
            }
            return Ok((data.clone(), rx));
        }
        Err(disconnected())
    }

    pub fn call(&mut self, op: &str, fields: Value) -> CliResult<Value> {
        self.request(op, fields, None).map(|r| r.0)
    }

    pub fn call_until(&mut self, op: &str, fields: Value, deadline: Instant) -> CliResult<Value> {
        if Instant::now() >= deadline {
            return Err(timeout());
        }
        self.request(op, fields, Some(deadline)).map(|r| r.0)
    }

    pub fn stream<F>(
        &mut self,
        mut after: u64,
        duration: Option<Duration>,
        mut handle: F,
    ) -> CliResult<()>
    where
        F: FnMut(Value) -> CliResult<bool>,
    {
        let end = Instant::now() + duration.unwrap_or(self.opts.timeout());
        let mut reconnects = 0;
        loop {
            let (ack, rx) = self.request("watch", json!({"after":after}), Some(end))?;
            if ack["protocol"] != 1 || ack["after"] != after {
                return Err(incomplete());
            }
            loop {
                let mut msg = match read(&rx, end) {
                    Ok(msg) => msg,
                    Err(e)
                        if e.code == "TIMEOUT"
                            && duration.is_some()
                            && self.opts.count.is_none() =>
                    {
                        return Ok(())
                    }
                    Err(e) if e.code == "DEVICE_LOST" && reconnects < self.opts.retries => {
                        reconnects += 1;
                        break;
                    }
                    Err(e) => return Err(e),
                };
                let event = msg.get_mut("event").ok_or_else(incomplete)?.take();
                let seq = event["sequence"].as_u64().ok_or_else(incomplete)?;
                if seq <= after && event["kind"] != "snapshot" {
                    continue;
                }
                frame(&event["frame"])?;
                if !event["kind"].is_string()
                    || !event["epoch"].is_u64()
                    || !event["revision"].is_u64()
                {
                    return Err(incomplete());
                }
                after = seq;
                if handle(event)? {
                    return Ok(());
                }
            }
        }
    }
}
