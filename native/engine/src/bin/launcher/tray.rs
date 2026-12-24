use super::control::{self, Action, UNKNOWN};
use super::{instance, options, win, Result};
use std::io::Write;
use std::path::Path;
use std::process::Child;
use std::sync::mpsc::{self, Sender};
use std::time::{Duration, Instant};

type Response = (Action, Result<String>);

#[derive(Default)]
struct Pending(Vec<Action>);

impl Pending {
    fn start(&mut self, root: &Path, pid: u32, action: Action, tx: &Sender<Response>) {
        // 每类最多一个未完成请求。静音不排在状态、打开网页或停流之后。
        if self.0.contains(&action) {
            return;
        }
        let root = root.to_owned();
        let tx = tx.clone();
        if std::thread::Builder::new()
            .spawn(move || {
                let result =
                    control::request(&root, instance::PIPE, pid, action).and_then(|value| {
                        if action == Action::Show {
                            instance::browse(&value)?;
                            Ok(String::new())
                        } else {
                            Ok(value)
                        }
                    });
                let _ = tx.send((action, result));
            })
            .is_ok()
        {
            self.0.push(action);
        } else {
            win::alert("无法提交托盘请求，请重试并核实原生流状态。");
        }
    }
}

fn shortcut(enabled: bool, success: bool) -> &'static str {
    match (enabled, success) {
        (true, true) => "本次已启用 Ctrl+Alt+M 紧急静音",
        (false, true) => "已关闭快捷键",
        (false, false) => "Ctrl+Alt+M 冲突或注册失败，未启用。请用托盘静音。",
        (true, false) => "快捷键注销失败，仍启用至启动器退出",
    }
}

fn color(status: &str) -> [u8; 3] {
    if status.contains("录制中")
        || status.contains("录制暂停")
        || status.contains("录制收尾")
        || status.contains("准备录制")
    {
        [184, 30, 57]
    } else if status.contains("采集中") {
        [0, 117, 80]
    } else if status.contains("未知") {
        [156, 89, 0]
    } else {
        [37, 65, 131]
    }
}

// 独立轮询，菜单展开时也检测状态变化和宿主退出。只在状态改变时关闭过时的菜单。
fn monitor(
    root: &Path,
    child: &mut Child,
    wake: win::Wake,
    updates: Sender<String>,
    refresh: mpsc::Receiver<()>,
    mut print_origin: bool,
) -> Result<()> {
    let pid = child.id();
    let mut previous = String::new();
    while child.try_wait()?.is_none() {
        // 无窗口子进程不继承控制台。--no-open 由启动器输出核验过的本机地址。
        if print_origin {
            if let Ok(origin) = control::request(root, instance::PIPE, pid, Action::Show) {
                let _ = writeln!(std::io::stdout(), "AudioLens Live 本机网页 {origin}/");
                print_origin = false;
            }
        }
        let value = control::request(root, instance::PIPE, pid, Action::Status)
            .unwrap_or_else(|_| UNKNOWN.into());
        if value != previous {
            previous = value.clone();
            if updates.send(value).is_err() {
                break;
            }
            wake.changed();
        }
        match refresh.recv_timeout(Duration::from_millis(400)) {
            Err(mpsc::RecvTimeoutError::Disconnected) => break,
            Ok(()) => previous.clear(),
            _ => (),
        }
    }
    Ok(())
}

pub fn prepare(dialogs: bool) -> Result<win::Window> {
    let window = win::Window::new()?;
    if dialogs && !window.notify(&format!("AudioLens Live · {UNKNOWN}"), "", color(UNKNOWN)) {
        return Err("无法显示通知区域图标".into());
    }
    Ok(window)
}

// 消息泵失效后不能只等待一个没有终端入口的宿主，也不能强杀正在收尾的录制。
pub fn shutdown(root: &Path, child: &mut Child) -> Result<std::process::ExitStatus> {
    while child.try_wait()?.is_none() {
        if control::request(root, instance::PIPE, child.id(), Action::Quit).is_ok() {
            break;
        }
        if child.try_wait()?.is_none() {
            win::alert("托盘不可用，尚未确认停流和退出。请检查本机服务，点击确定重试安全退出。");
        }
    }
    Ok(child.wait()?)
}

pub fn run(
    root: &Path,
    child: &mut Child,
    mut window: win::Window,
    options: &options::Launch,
) -> Result<()> {
    let dialogs = options.dialogs();
    let print_origin = dialogs && options.no_open;
    let wake = window.wake();
    let pid = child.id();
    let (updates, states) = mpsc::channel();
    let (poll, refresh) = mpsc::sync_channel(1);
    std::thread::scope(|scope| {
        let worker = std::thread::Builder::new().spawn_scoped(scope, move || {
            let result = monitor(root, child, wake, updates, refresh, print_origin);
            wake.changed();
            result
        })?;
        let result = pump(root, pid, &mut window, states, poll, dialogs);
        worker.join().map_err(|_| "状态线程异常")??;
        result
    })
}

#[derive(Default)]
struct Visibility {
    ready: bool,
    missing_since: Option<Instant>,
}

impl Visibility {
    // 仅在托盘正常且宿主已返回经过 PID 校验的状态时，首次允许脱离控制台。
    fn update(&mut self, shown: bool, status: &str, now: Instant) -> Result<bool> {
        if !shown {
            // Explorer 重启时允许原有图标重建逻辑继续工作。
            if now.duration_since(*self.missing_since.get_or_insert(now)) >= Duration::from_secs(5)
            {
                return Err("通知区域图标持续不可用".into());
            }
            return Ok(false);
        }
        self.missing_since = None;
        let detach = !self.ready && status != UNKNOWN;
        self.ready |= detach;
        Ok(detach)
    }
}

fn pump(
    root: &Path,
    pid: u32,
    window: &mut win::Window,
    states: mpsc::Receiver<String>,
    poll: mpsc::SyncSender<()>,
    dialogs: bool,
) -> Result<()> {
    let (tx, rx) = mpsc::channel::<Response>();
    let mut pending = Pending::default();
    let mut status = UNKNOWN.to_string();
    let mut notice = String::new();
    let mut refresh = Instant::now();
    let mut available = true;
    let mut visibility = Visibility::default();
    let mut feedback = String::new();
    let mut expiry = refresh;
    loop {
        let now = Instant::now();
        while let Some(value) = match states.try_recv() {
            Ok(value) => Some(value),
            Err(mpsc::TryRecvError::Empty) => None,
            Err(mpsc::TryRecvError::Disconnected) => return Ok(()),
        } {
            status = value;
            refresh = now;
        }
        for (action, result) in rx.try_iter() {
            pending.0.retain(|&a| a != action);
            notice = result.unwrap_or_else(|e| {
                let _ = writeln!(std::io::stderr(), "托盘操作未确认 ({action:?})：{e}");
                match action {
                    Action::Mute => "未确认紧急静音，请检查原生会话并重试",
                    Action::StopRecording => "未确认停止录制，请核实录制状态",
                    Action::Stop => "未确认停止，请核实采集状态",
                    Action::Quit => "未确认退出，请核实托盘状态并重试",
                    _ => "无法打开窗口，请核实本机网页地址",
                }
                .into()
            });
            if action != Action::Show {
                status = UNKNOWN.to_owned();
                let _ = poll.try_send(());
                refresh = now;
            }
        }
        if now >= refresh || !notice.is_empty() {
            if !notice.is_empty() {
                let _ = writeln!(std::io::stderr(), "{notice}");
                feedback.clone_from(&notice);
                expiry = now + Duration::from_secs(8);
            }
            let ok = window.notify(
                &format!("AudioLens Live · {status}"),
                &notice,
                color(&status),
            );
            if dialogs {
                if visibility.update(ok, &status, now)? {
                    win::detach_private_console();
                }
            } else if !ok && available {
                eprintln!("暂时无法显示托盘。控制台可输入 mute、stop 或 quit。");
            }
            available = ok;
            notice.clear();
            refresh = now + Duration::from_secs(1);
        }
        match window.next()? {
            0x203 => pending.start(root, pid, Action::Show, &tx), // WM_LBUTTONDBLCLK
            0x205 => {
                let mut rows = vec![(0, win::DISABLED, status.as_str())];
                if !feedback.is_empty() && Instant::now() < expiry {
                    rows.push((0, win::DISABLED, &feedback));
                }
                rows.extend([
                    (1, 0, "显示窗口"),
                    (2, 0, "紧急静音（仅 AudioLens 原生输出）"),
                    (6, 0, "停止录制（保留采集及原生流）"),
                    (3, 0, "停止采集及原生流"),
                    (
                        4,
                        if window.enabled { win::CHECKED } else { 0 },
                        "本次启用 Ctrl+Alt+M 紧急静音",
                    ),
                    (5, 0, "退出 AudioLens Live"),
                ]);
                match window.menu(&rows) {
                    Ok(1) => pending.start(root, pid, Action::Show, &tx),
                    Ok(2) => pending.start(root, pid, Action::Mute, &tx),
                    Ok(6) => pending.start(root, pid, Action::StopRecording, &tx),
                    Ok(3) => pending.start(root, pid, Action::Stop, &tx),
                    Ok(4) => {
                        let ok = window.toggle();
                        notice = shortcut(window.enabled, ok).into();
                    }
                    Ok(5) => pending.start(root, pid, Action::Quit, &tx),
                    Err(error) if dialogs => return Err(error),
                    Err(_) => notice = "托盘菜单不可用，请使用控制台".into(),
                    _ => (),
                }
            }
            _ => (),
        }
        if window.pressed() {
            pending.start(root, pid, Action::Mute, &tx);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn detach_once_after_verified_status_and_recover_transient_icon_loss() -> Result<()> {
        let mut visibility = Visibility::default();
        let now = Instant::now();
        let later = |seconds| now + Duration::from_secs(seconds);
        let status = "原生流未运行 · 静音不适用 · 未采集 · 未录制";
        assert!(!visibility.update(true, UNKNOWN, now)?);
        assert!(!visibility.update(false, status, now)?);
        assert!(visibility.update(true, status, later(3))?);
        assert!(!visibility.update(false, status, later(6))?);
        assert!(!visibility.update(true, status, later(8))?);
        assert!(!visibility.update(false, UNKNOWN, later(9))?);
        assert!(visibility.update(false, UNKNOWN, later(14)).is_err());
        Ok(())
    }

    #[test]
    fn conflict_does_not_claim_registration() {
        assert!(shortcut(false, false).contains("冲突"));
        assert!(shortcut(true, false).contains("仍启用"));
        assert!(shortcut(true, true).contains("本次"));
        assert!(shortcut(false, true).contains("关闭"));
    }
    #[test]
    fn recording_indicator_survives_emergency() {
        assert_ne!(color("紧急静音 · 采集中 · 录制中"), color("采集中"));
        assert_ne!(color(UNKNOWN), color("未采集 · 未录制"));
    }
}
