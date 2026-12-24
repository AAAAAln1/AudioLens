//! 虚拟声卡中转时的默认播放接管：由独立 `global-set` 进程写入并可条件恢复。
//! 本模块只负责启动、等待回执、转交恢复请求与回收进程；不直接写系统设置。
use crate::{Fault, Result};
use std::io::{BufRead, BufReader, Write};
use std::path::Path;
use std::process::{Child, Command, Stdio};
use std::sync::mpsc::{self, Receiver, RecvTimeoutError};
use std::thread;
use std::time::{Duration, Instant};

const APPLY_TIMEOUT: Duration = Duration::from_secs(6);
const RESTORE_TIMEOUT: Duration = Duration::from_secs(6);
const EXIT_TIMEOUT: Duration = Duration::from_secs(2);

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum GuardEvent {
    Applied,
    Restored,
    Other,
    Closed,
}

// 只认引擎约定的 JSON 行；未知内容不改变状态机。
pub(crate) fn parse_event(line: &str) -> GuardEvent {
    let Ok(value) = serde_json::from_str::<serde_json::Value>(line) else {
        return GuardEvent::Other;
    };
    match value.get("event").and_then(|v| v.as_str()) {
        Some("applied") => GuardEvent::Applied,
        Some("restored") => GuardEvent::Restored,
        _ => GuardEvent::Other,
    }
}

// 恢复依赖的授权标志在子进程自身实现；这里仅组装固定的 global-set 命令。
pub(crate) fn guard_command(exe: &Path, session: &str, target: &str) -> Command {
    let mut cmd = Command::new(exe);
    cmd.arg("global-set")
        .arg(session)
        .arg(target)
        .arg("--local-authorized")
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::null());
    cmd
}

fn wait_event(events: &Receiver<GuardEvent>, wanted: GuardEvent, timeout: Duration) -> Result<()> {
    let deadline = Instant::now() + timeout;
    loop {
        let Some(left) = deadline.checked_duration_since(Instant::now()) else {
            return Err(Fault::Timeout);
        };
        match events.recv_timeout(left) {
            Ok(GuardEvent::Closed) => return Err(Fault::DeviceLost),
            Ok(event) if event == wanted => return Ok(()),
            Ok(_) => {}
            Err(RecvTimeoutError::Timeout) => return Err(Fault::Timeout),
            Err(RecvTimeoutError::Disconnected) => return Err(Fault::DeviceLost),
        }
    }
}

pub(crate) struct GlobalGuard {
    child: Child,
    events: Receiver<GuardEvent>,
    finished: bool,
}

impl GlobalGuard {
    pub(crate) fn start(
        session: &str,
        target: &str,
        output: &str,
        defaults: &[String; 3],
    ) -> Result<Self> {
        let exe = std::env::current_exe().map_err(|_| Fault::Internal)?;
        let mut cmd = guard_command(&exe, session, target);
        cmd.env("AUDIOLENS_GUARD_OUTPUT", output)
            .env("AUDIOLENS_GUARD_DEFAULTS", defaults.join(","));
        Self::spawn(&mut cmd)
    }

    fn spawn(cmd: &mut Command) -> Result<Self> {
        let mut child = cmd.spawn().map_err(|_| Fault::Internal)?;
        let Some(stdout) = child.stdout.take() else {
            drop(child.stdin.take());
            return Err(Fault::IncompleteSession);
        };
        let (tx, events) = mpsc::channel();
        thread::spawn(move || {
            let mut reader = BufReader::new(stdout);
            let mut line = String::new();
            loop {
                line.clear();
                match reader.read_line(&mut line) {
                    Ok(0) | Err(_) => break,
                    Ok(_) => {
                        if tx.send(parse_event(&line)).is_err() {
                            return;
                        }
                    }
                }
            }
            let _ = tx.send(GuardEvent::Closed);
        });
        let mut guard = Self {
            child,
            events,
            finished: false,
        };
        if wait_event(&guard.events, GuardEvent::Applied, APPLY_TIMEOUT).is_err() {
            // 仅在尚未发布 ready 时允许请求启动回滚。子进程可能仍在处理部分写入。
            let _ = guard.restore();
            return Err(Fault::IncompleteSession);
        }
        Ok(guard)
    }

    // 会话期间监护进程提前退出，说明默认设备已被用户更改或恢复记录异常；
    // 保留用户的选择，由会话上层结束本次调音。
    pub(crate) fn exited(&mut self) -> bool {
        self.finished || matches!(self.child.try_wait(), Ok(Some(_)) | Err(_))
    }

    // 输出设备被拔掉后通知监控进程更换归还目标，避免下次退出仍尝试写回已消失的设备。
    pub(crate) fn retarget(&mut self, output: &str) -> Result<()> {
        if output.len() != 64
            || !output
                .bytes()
                .all(|b| b.is_ascii_hexdigit() && !b.is_ascii_uppercase())
        {
            return Err(Fault::InvalidParam);
        }
        if self.exited() {
            return Err(Fault::IncompleteSession);
        }
        let stdin = self.child.stdin.as_mut().ok_or(Fault::IncompleteSession)?;
        stdin
            .write_all(format!("retarget {output}\n").as_bytes())
            .and_then(|_| stdin.flush())
            .map_err(|_| Fault::IncompleteSession)
    }

    pub(crate) fn restore(&mut self) -> Result<()> {
        if self.finished {
            return Ok(());
        }
        if self.child.try_wait().ok().flatten().is_some() {
            self.finished = true;
            return Err(Fault::RevisionConflict);
        }
        if let Some(stdin) = self.child.stdin.as_mut() {
            let _ = stdin.write_all(b"restore\n").and_then(|_| stdin.flush());
        }
        let outcome = wait_event(&self.events, GuardEvent::Restored, RESTORE_TIMEOUT);
        drop(self.child.stdin.take());
        self.reap();
        self.finished = true;
        outcome
    }

    fn reap(&mut self) {
        let deadline = Instant::now() + EXIT_TIMEOUT;
        while Instant::now() < deadline {
            if matches!(self.child.try_wait(), Ok(Some(_)) | Err(_)) {
                return;
            }
            thread::sleep(Duration::from_millis(10));
        }
        // 超时后让独立进程完成恢复，不中断系统写入。
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::ffi::OsString;

    #[test]
    fn parses_guard_events_and_ignores_unrelated_lines() {
        assert_eq!(
            parse_event("{\"event\":\"applied\"}\n"),
            GuardEvent::Applied
        );
        assert_eq!(
            parse_event("{\"event\":\"restored\"}\n"),
            GuardEvent::Restored
        );
        assert_eq!(parse_event("{\"event\":\"other\"}\n"), GuardEvent::Other);
        assert_eq!(parse_event("not json\n"), GuardEvent::Other);
        assert_eq!(parse_event(""), GuardEvent::Other);
    }

    #[test]
    fn builds_only_the_local_authorized_global_set_command() {
        let target = "a".repeat(64);
        let guest = |s: &str| OsString::from(s);
        let cmd = guard_command(
            Path::new("audiolens-engine.exe"),
            "0123456789abcdef0123456789abcdef",
            &target,
        );
        let args: Vec<OsString> = cmd.get_args().map(OsString::from).collect();
        assert_eq!(
            args,
            [
                guest("global-set"),
                guest("0123456789abcdef0123456789abcdef"),
                guest(&target),
                guest("--local-authorized"),
            ]
        );
        assert_eq!(cmd.get_program(), OsString::from("audiolens-engine.exe"));
    }

    #[test]
    fn waits_for_applied_and_reports_early_close_or_timeout() {
        let (tx, rx) = mpsc::channel();
        tx.send(GuardEvent::Other).unwrap();
        tx.send(GuardEvent::Applied).unwrap();
        assert_eq!(
            wait_event(&rx, GuardEvent::Applied, Duration::from_millis(100)),
            Ok(())
        );
        let (tx, rx) = mpsc::channel();
        tx.send(GuardEvent::Closed).unwrap();
        assert_eq!(
            wait_event(&rx, GuardEvent::Applied, Duration::from_millis(100)),
            Err(Fault::DeviceLost)
        );
        let (_tx, rx) = mpsc::channel();
        assert_eq!(
            wait_event(&rx, GuardEvent::Restored, Duration::from_millis(5)),
            Err(Fault::Timeout)
        );
    }
}
