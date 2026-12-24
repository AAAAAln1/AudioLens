#![windows_subsystem = "windows"]

mod host;

use host::{Activity, Host};
use std::{process::ExitCode, ptr::null_mut, sync::Mutex};
use tauri::{
    menu::{Menu, MenuItem, Submenu},
    tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent},
    webview::NewWindowResponse,
    AppHandle, Manager, WebviewUrl, WebviewWindowBuilder, WindowEvent,
};
use windows_sys::Win32::UI::{
    Shell::ShellExecuteW,
    WindowsAndMessaging::{
        MessageBoxW, IDOK, MB_DEFBUTTON2, MB_ICONWARNING, MB_OK, MB_OKCANCEL, MB_SETFOREGROUND,
        SW_SHOWNORMAL,
    },
};

const TITLE: &str = "AudioLens Desktop";
const VERSION: &str = concat!("audiolens-desktop ", env!("CARGO_PKG_VERSION"));
const NO_HOST: &str =
    "未找到可信的 AudioLens Live 本机服务。请先启动 N 并启用默认控制管道，再打开桌面端。";
const NO_RUNTIME: &str = "未检测到 Microsoft Edge WebView2 运行时。请从 Microsoft 官方 WebView2 下载页安装 Evergreen 独立安装程序（x64），然后重新启动桌面端。\nhttps://developer.microsoft.com/microsoft-edge/webview2/";

fn wide(text: &str) -> Vec<u16> {
    text.encode_utf16().chain([0]).collect()
}

fn alert(text: &str) {
    unsafe {
        MessageBoxW(
            null_mut(),
            wide(text).as_ptr(),
            wide(TITLE).as_ptr(),
            MB_OK | MB_ICONWARNING,
        );
    }
}

// 仅保留后台由用户决定。取消、关闭提示或无法核实状态时都保持窗口可见且不操作会话。
fn may_hide(host: &Host) -> bool {
    let activity = host.activity();
    if !activity.needs_confirmation() {
        return true;
    }
    let message = match activity {
        Activity::Active => {
            "本机音频仍在采集、监听或录音。隐藏窗口不会停止后台声音或录制。\n\n要继续保留后台运行并隐藏窗口吗？\n\n选择“取消”保留当前窗口。需要停止音频时，请先在调音台点击“停止调音”，或使用本机音频托盘停止。"
        }
        _ => {
            "无法确认本机是否仍在采集、监听或录音。隐藏窗口不会停止本机音频。\n\n要继续隐藏窗口吗？\n\n选择“取消”保留当前窗口。"
        }
    };
    let title = "AudioLens Desktop · 后台音频确认";
    unsafe {
        MessageBoxW(
            null_mut(),
            wide(message).as_ptr(),
            wide(title).as_ptr(),
            MB_OKCANCEL | MB_DEFBUTTON2 | MB_ICONWARNING | MB_SETFOREGROUND,
        ) == IDOK
    }
}

fn browser(host: &Host) {
    if !host.owns_listener() {
        alert(NO_HOST);
        return;
    }
    let result = unsafe {
        ShellExecuteW(
            null_mut(),
            wide("open").as_ptr(),
            wide(host.url.as_str()).as_ptr(),
            null_mut(),
            null_mut(),
            SW_SHOWNORMAL,
        )
    };
    if result as isize <= 32 {
        alert(&format!("无法启动默认浏览器，请访问 {}", host.url));
    }
}

fn show(app: &AppHandle) -> tauri::Result<()> {
    if let Some(window) = app.get_webview_window("main") {
        window.show()?;
        window.unminimize()?;
        window.set_focus()?;
    }
    Ok(())
}

const LEVELS: [u16; 10] = [50, 67, 75, 90, 100, 110, 125, 150, 175, 200];
const NORMAL: usize = 4;

fn level(current: usize, id: &str) -> usize {
    match id {
        "larger" => (current + 1).min(LEVELS.len() - 1),
        "smaller" => current.saturating_sub(1),
        _ => NORMAL,
    }
}

fn action(app: &AppHandle, id: &str) -> tauri::Result<()> {
    let Some(window) = app.get_webview_window("main") else {
        return Ok(());
    };
    match id {
        "show" => show(app)?,
        "hide" => {
            if may_hide(&app.state::<Host>()) {
                window.hide()?;
            }
        }
        "web" => browser(&app.state::<Host>()),
        "quit" => app.exit(0),
        "larger" | "smaller" | "normal" => {
            let zoom = app.state::<Mutex<usize>>();
            let mut current = zoom.lock().unwrap_or_else(|e| e.into_inner());
            let next = level(*current, id);
            window.set_zoom(f64::from(LEVELS[next]) / 100.0)?;
            *current = next;
            window.set_title(&format!("{TITLE} · {}%", LEVELS[next]))?;
        }
        _ => (),
    }
    Ok(())
}

fn setup(app: &mut tauri::App) -> Result<(), Box<dyn std::error::Error>> {
    let host = app.state::<Host>().inner().clone();
    let icon = app.default_window_icon().ok_or("缺少桌面图标")?.clone();
    let item = |id, title, key: Option<&str>| MenuItem::with_id(app, id, title, true, key);
    let open = item("web", "在浏览器中打开", Some("Ctrl+Shift+B"))?;
    let hide = item("hide", "隐藏到托盘", Some("Ctrl+W"))?;
    let quit = item("quit", "退出桌面端（保留本机服务）", Some("Ctrl+Q"))?;
    let restore = item("show", "显示主窗口", None)?;
    let larger = item("larger", "放大", Some("Ctrl+Equal"))?;
    let smaller = item("smaller", "缩小", Some("Ctrl+Minus"))?;
    let normal = item("normal", "实际大小", Some("Ctrl+0"))?;
    let file = Submenu::with_items(app, "窗口", true, &[&open, &hide, &quit])?;
    let view = Submenu::with_items(app, "视图", true, &[&larger, &smaller, &normal])?;
    let menu = Menu::with_items(app, &[&file, &view])?;
    let tray = Menu::with_items(app, &[&restore, &open, &hide, &quit])?;
    TrayIconBuilder::new()
        .icon(icon.clone())
        .tooltip("AudioLens Desktop · 单击显示窗口")
        .menu(&tray)
        .show_menu_on_left_click(false)
        .on_tray_icon_event(|tray, event| {
            if let TrayIconEvent::Click {
                button: MouseButton::Left,
                button_state: MouseButtonState::Up,
                ..
            } = event
            {
                if show(tray.app_handle()).is_err() {
                    alert("无法恢复窗口");
                }
            }
        })
        .build(app)?;
    WebviewWindowBuilder::new(app, "main", WebviewUrl::External(host.url.clone()))
        .title(TITLE)
        .inner_size(1200.0, 760.0)
        .min_inner_size(360.0, 400.0)
        .icon(icon)?
        .menu(menu)
        .skip_taskbar(false)
        .devtools(false)
        .disable_drag_drop_handler()
        .zoom_hotkeys_enabled(false)
        .on_navigation(move |url| host.allows(url) && host.owns_listener())
        .on_new_window(|_, _| NewWindowResponse::Deny)
        .build()?;
    Ok(())
}

fn run(host: Host) -> tauri::Result<()> {
    tauri::Builder::default()
        .plugin(tauri_plugin_single_instance::init(|app, _, _| {
            if show(app).is_err() {
                alert("无法恢复已有窗口");
            }
        }))
        .manage(host)
        .manage(Mutex::new(NORMAL))
        // 不向 N 网页注入调用密钥，也不注册任何前端命令。
        .invoke_system("")
        .setup(setup)
        .on_menu_event(|app, event| {
            if action(app, event.id().as_ref()).is_err() {
                alert("窗口操作失败，请重试。");
            }
        })
        .on_window_event(|window, event| {
            if let WindowEvent::CloseRequested { api, .. } = event {
                api.prevent_close();
                let host = window.app_handle().state::<Host>();
                if may_hide(&host) && window.hide().is_err() {
                    alert("无法隐藏窗口，可通过菜单退出桌面端。");
                }
            }
        })
        .run(tauri::generate_context!())
}

fn main() -> ExitCode {
    let args: Vec<_> = std::env::args_os().skip(1).collect();
    if args.len() > 1 {
        return ExitCode::from(2);
    }
    let check = match args.first().map(|s| s.to_str()) {
        Some(Some("--version")) => {
            println!("{VERSION}");
            return ExitCode::SUCCESS;
        }
        Some(Some("--check-env")) => true,
        None => false,
        _ => return ExitCode::from(2),
    };
    let runtime = tauri::webview_version().ok().filter(|v| !v.is_empty());
    let host = host::discover();
    if check {
        println!(
            "{}",
            serde_json::json!({
                "version": VERSION, "webview2": runtime, "hostPid": host.as_ref().map(|h| h.pid),
                "origin": host.as_ref().map(|h| h.url.origin().ascii_serialization()),
                "enginePid": host.as_ref().and_then(|h| h.engine)
            })
        );
        return ExitCode::from(if runtime.is_none() {
            3
        } else if host.is_none() {
            4
        } else {
            0
        });
    }
    if runtime.is_none() {
        if let Some(host) = host {
            browser(&host);
            alert(NO_RUNTIME);
        } else {
            alert(&format!("{NO_RUNTIME}\n{NO_HOST}"));
        }
        return ExitCode::from(3);
    }
    let Some(host) = host else {
        alert(NO_HOST);
        return ExitCode::from(4);
    };
    if let Err(error) = run(host.clone()) {
        eprintln!("{error}");
        browser(&host);
        alert("桌面窗口启动失败，请使用本机网页版。请检查 WebView2 运行时。");
        return ExitCode::FAILURE;
    }
    ExitCode::SUCCESS
}

#[test]
fn zoom_bounds_and_reset() {
    assert_eq!(LEVELS[level(NORMAL, "normal")], 100);
    assert_eq!(level(0, "smaller"), 0);
    assert_eq!(level(9, "larger"), 9);
    assert_eq!(level(level(6, "smaller"), "larger"), 6);
    assert_eq!(level(9, "normal"), NORMAL);
}
