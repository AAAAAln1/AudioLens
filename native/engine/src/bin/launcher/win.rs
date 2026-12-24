//! Win11 x64 托盘、控制台和本机提示。
#![allow(non_snake_case)]
use super::Result;
use std::io;
use std::ptr::null;
use windows::core::{w, PCWSTR};
use windows::Win32::UI::WindowsAndMessaging::{MessageBoxW, MB_ICONERROR, MB_OK};

pub type Handle = isize;
const CALLBACK: u32 = 0x8001;
const CHANGED: u32 = 0x8002;
pub const HOTKEY: u32 = 0x312;
pub const KEY_ID: usize = 29;
pub const DISABLED: u32 = 1;
pub const CHECKED: u32 = 8;

#[repr(C)]
#[derive(Default)]
struct Point {
    x: i32,
    y: i32,
}

#[repr(C)]
#[derive(Default)]
pub struct Message {
    pub hwnd: Handle,
    pub id: u32,
    pub w: usize,
    pub l: isize,
    time: u32,
    point: Point,
    private: u32,
}

#[repr(C)]
struct Class {
    style: u32,
    proc: unsafe extern "system" fn(Handle, u32, usize, isize) -> isize,
    class_extra: i32,
    window_extra: i32,
    module: Handle,
    icon: Handle,
    cursor: Handle,
    brush: Handle,
    menu: *const u16,
    name: *const u16,
}

#[repr(C)]
struct Notify {
    size: u32,
    hwnd: Handle,
    id: u32,
    flags: u32,
    callback: u32,
    icon: Handle,
    tip: [u16; 128],
    state: u32,
    mask: u32,
    info: [u16; 256],
    timeout: u32,
    title: [u16; 64],
    info_flags: u32,
    guid: [u32; 4],
    balloon: Handle,
}

#[link(name = "shell32")]
extern "system" {
    fn Shell_NotifyIconW(action: u32, data: *const Notify) -> i32;
}
#[link(name = "kernel32")]
extern "system" {
    fn GetModuleHandleW(name: *const u16) -> Handle;
    fn GetConsoleProcessList(ids: *mut u32, capacity: u32) -> u32;
    fn FreeConsole() -> i32;
}
#[link(name = "user32")]
extern "system" {
    fn RegisterClassW(class: *const Class) -> u16;
    fn UnregisterClassW(name: *const u16, module: Handle) -> i32;
    fn CreateWindowExW(
        ex: u32,
        class: *const u16,
        title: *const u16,
        style: u32,
        x: i32,
        y: i32,
        width: i32,
        height: i32,
        parent: Handle,
        menu: Handle,
        module: Handle,
        param: usize,
    ) -> Handle;
    fn DestroyWindow(hwnd: Handle) -> i32;
    fn DefWindowProcW(hwnd: Handle, msg: u32, w: usize, l: isize) -> isize;
    fn SetTimer(hwnd: Handle, id: usize, ms: u32, callback: usize) -> usize;
    fn GetMessageW(msg: *mut Message, hwnd: Handle, min: u32, max: u32) -> i32;
    fn DispatchMessageW(msg: *const Message) -> isize;
    fn PostMessageW(hwnd: Handle, msg: u32, w: usize, l: isize) -> i32;
    fn CreateIcon(
        module: Handle,
        width: i32,
        height: i32,
        planes: u8,
        bits: u8,
        and: *const u8,
        xor: *const u8,
    ) -> Handle;
    fn DestroyIcon(icon: Handle) -> i32;
    fn GetCursorPos(point: *mut Point) -> i32;
    fn CreatePopupMenu() -> Handle;
    fn AppendMenuW(menu: Handle, flags: u32, id: usize, text: *const u16) -> i32;
    fn DestroyMenu(menu: Handle) -> i32;
    fn SetForegroundWindow(hwnd: Handle) -> i32;
    fn TrackPopupMenu(
        menu: Handle,
        flags: u32,
        x: i32,
        y: i32,
        reserved: i32,
        hwnd: Handle,
        rect: usize,
    ) -> u32;
    fn RegisterHotKey(hwnd: Handle, id: i32, modifiers: u32, key: u32) -> i32;
    fn UnregisterHotKey(hwnd: Handle, id: i32) -> i32;
    fn EndMenu() -> i32;
}

fn wide(text: &str) -> Vec<u16> {
    text.encode_utf16().chain([0]).collect()
}

pub fn alert(text: &str) {
    let text = wide(text);
    unsafe {
        MessageBoxW(
            None,
            PCWSTR(text.as_ptr()),
            w!("AudioLens Live"),
            MB_OK | MB_ICONERROR,
        );
    }
}

pub fn detach_private_console() {
    // 双击会分配独占控制台。不要隐藏 PowerShell、cmd 或 Windows Terminal 的共享窗口。
    let mut pid = 0;
    unsafe {
        if GetConsoleProcessList(&mut pid, 1) == 1 && pid == std::process::id() {
            FreeConsole();
        }
    }
}

// 托盘回调与热键在菜单的嵌套消息循环中也可能到达。热键先结束菜单。
thread_local! {
    static KEY: std::cell::Cell<bool> = const { std::cell::Cell::new(false) };
    static CLICK: std::cell::Cell<isize> = const { std::cell::Cell::new(0) };
    static IN_MENU: std::cell::Cell<bool> = const { std::cell::Cell::new(false) };
}
unsafe extern "system" fn procedure(hwnd: Handle, msg: u32, w: usize, l: isize) -> isize {
    match msg {
        CALLBACK if w == 1 && matches!(l, 0x203 | 0x205) => {
            CLICK.set(l);
            0
        }
        HOTKEY | CHANGED
            if w == KEY_ID && (msg == CHANGED || matches!(l, 0x004d0003 | 0x004d4003)) =>
        {
            if msg == HOTKEY {
                KEY.set(true);
            }
            if IN_MENU.get() {
                EndMenu();
            }
            0
        }
        0x10 => 0, // WM_CLOSE 无权关闭宿主，退出必须来自本机菜单。
        _ => DefWindowProcW(hwnd, msg, w, l),
    }
}

pub struct Window {
    hwnd: Handle,
    module: Handle,
    name: Vec<u16>,
    shown: std::cell::Cell<bool>,
    pub enabled: bool,
}

#[derive(Clone, Copy)]
pub struct Wake(Handle);

impl Wake {
    pub fn changed(self) {
        unsafe {
            PostMessageW(self.0, CHANGED, KEY_ID, 0);
        }
    }
}

impl Window {
    pub fn new() -> Result<Self> {
        let name = wide("AudioLens.Live.Tray");
        unsafe {
            let module = GetModuleHandleW(null());
            let class = Class {
                style: 0,
                proc: procedure,
                class_extra: 0,
                window_extra: 0,
                module,
                icon: 0,
                cursor: 0,
                brush: 0,
                menu: null(),
                name: name.as_ptr(),
            };
            if module == 0 || RegisterClassW(&class) == 0 {
                return Err(io::Error::last_os_error().into());
            }
            let hwnd = CreateWindowExW(
                0,
                name.as_ptr(),
                name.as_ptr(),
                0,
                0,
                0,
                0,
                0,
                0,
                0,
                module,
                0,
            );
            let window = Self {
                hwnd,
                module,
                name,
                enabled: false,
                shown: Default::default(),
            };
            if hwnd == 0 || SetTimer(hwnd, 1, 80, 0) == 0 {
                return Err(io::Error::last_os_error().into());
            }
            Ok(window)
        }
    }

    pub fn wake(&self) -> Wake {
        Wake(self.hwnd)
    }

    pub fn next(&self) -> Result<isize> {
        let mut msg = Message::default();
        unsafe {
            if GetMessageW(&mut msg, 0, 0, 0) <= 0 {
                return Err("托盘消息循环结束".into());
            }
            DispatchMessageW(&msg);
        }
        Ok(CLICK.replace(0))
    }

    pub fn pressed(&self) -> bool {
        KEY.replace(false) && self.enabled
    }

    pub fn toggle(&mut self) -> bool {
        self.toggle_with(|hwnd, enable| unsafe {
            if enable {
                RegisterHotKey(hwnd, KEY_ID as i32, 0x4003, b'M' as u32) != 0 // NOREPEAT | CTRL | ALT
            } else {
                UnregisterHotKey(hwnd, KEY_ID as i32) != 0
            }
        })
    }

    fn toggle_with(&mut self, change: impl FnOnce(Handle, bool) -> bool) -> bool {
        let success = change(self.hwnd, !self.enabled);
        if success {
            self.enabled = !self.enabled;
        }
        success
    }

    pub fn menu(&self, rows: &[(usize, u32, &str)]) -> Result<u32> {
        unsafe {
            let mut point = Point::default();
            if GetCursorPos(&mut point) == 0 {
                return Err(io::Error::last_os_error().into());
            }
            let menu = CreatePopupMenu();
            if menu == 0 {
                return Err(io::Error::last_os_error().into());
            }
            for &(id, flags, text) in rows {
                if AppendMenuW(menu, flags, id, wide(text).as_ptr()) == 0 {
                    DestroyMenu(menu);
                    return Err("无法创建托盘菜单".into());
                }
            }
            SetForegroundWindow(self.hwnd);
            // TPM_RETURNCMD | TPM_NONOTIFY | TPM_RIGHTBUTTON。只处理菜单实际返回值。
            IN_MENU.set(true);
            let choice = TrackPopupMenu(menu, 0x182, point.x, point.y, 0, self.hwnd, 0);
            IN_MENU.set(false);
            PostMessageW(self.hwnd, 0, 0, 0);
            DestroyMenu(menu);
            Ok(choice)
        }
    }

    pub fn notify(&self, tip: &str, notice: &str, color: [u8; 3]) -> bool {
        unsafe {
            let mut data = self.data();
            let mask = [0u8; 32];
            let pixels = icon(color);
            data.icon = CreateIcon(self.module, 16, 16, 1, 32, mask.as_ptr(), pixels.as_ptr());
            if data.icon == 0 {
                return false;
            }
            data.flags = 7; // NIF_MESSAGE | NIF_ICON | NIF_TIP
            data.callback = CALLBACK;
            copy(&mut data.tip, tip);
            if !notice.is_empty() {
                data.flags |= 16;
                copy(&mut data.info, notice);
                copy(&mut data.title, "AudioLens Live");
                data.info_flags = 1 | 16; // 静默通知
            }
            // Explorer 重启后 MODIFY 失败，重新添加同一个图标。
            let ok = (self.shown.get() && Shell_NotifyIconW(1, &data) != 0)
                || Shell_NotifyIconW(0, &data) != 0;
            if ok {
                self.shown.set(true);
            }
            DestroyIcon(data.icon);
            ok
        }
    }

    fn data(&self) -> Notify {
        // 全部字段均为整数、整数数组或句柄，零初始化符合 NOTIFYICONDATAW。
        let mut data: Notify = unsafe { std::mem::zeroed() };
        data.size = std::mem::size_of::<Notify>() as u32;
        data.hwnd = self.hwnd;
        data.id = 1;
        data
    }
}

fn copy(dst: &mut [u16], text: &str) {
    let max = dst.len() - 1;
    for (slot, unit) in dst.iter_mut().take(max).zip(text.encode_utf16()) {
        *slot = unit;
    }
}

// BGRA 波形图标。红色指示录制，绿色指示采集，琥珀色表示未知。
fn icon([r, g, b]: [u8; 3]) -> [u8; 1024] {
    let mut pixels = [0; 1024];
    for (i, pixel) in pixels.chunks_exact_mut(4).enumerate() {
        let x = i % 16;
        let y = i / 16;
        let h = [0, 2, 4, 6, 3, 5, 2, 0][x / 2];
        let bar = x % 2 == 0 && (8 - h..8 + h).contains(&y);
        let value = if bar {
            [255, 255, 255, 255]
        } else {
            [b, g, r, 255]
        };
        pixel.copy_from_slice(&value);
    }
    pixels
}

impl Drop for Window {
    fn drop(&mut self) {
        if self.enabled {
            self.toggle();
        }
        unsafe {
            if self.hwnd != 0 {
                if self.shown.get() {
                    Shell_NotifyIconW(2, &self.data());
                }
                DestroyWindow(self.hwnd);
            }
            UnregisterClassW(self.name.as_ptr(), self.module);
        }
    }
}

#[test]
fn hidden_window_receives_only_its_own_events() -> Result<()> {
    assert_eq!(std::mem::size_of::<Notify>(), 976);
    let mut window = Window::new()?;
    assert!(!window.enabled);
    unsafe {
        assert_ne!(PostMessageW(window.hwnd, CALLBACK, 1, 0x205), 0);
        assert_ne!(PostMessageW(window.hwnd, HOTKEY, KEY_ID, 0x004d0003), 0);
    }
    // 系统窗口初始化消息、定时器与键盘消息没有固定的相对顺序。
    let deadline = std::time::Instant::now() + std::time::Duration::from_secs(2);
    let mut clicked = false;
    while !clicked || !KEY.get() {
        assert!(std::time::Instant::now() < deadline, "未收到窗口消息");
        clicked |= window.next()? == 0x205;
    }
    assert!(!window.pressed());
    assert!(!window.toggle_with(|_, _| false));
    assert!(!window.enabled);
    assert!(window.toggle_with(|_, enable| enable));
    unsafe {
        procedure(window.hwnd, HOTKEY, KEY_ID, 0x004d4003);
    }
    assert!(window.pressed());
    assert!(!window.pressed());
    assert!(!window.toggle_with(|_, _| false));
    assert!(window.enabled);
    assert!(window.toggle_with(|_, enable| !enable));
    assert!(!window.enabled);
    Ok(())
}
