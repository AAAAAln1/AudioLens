//! 只从当前 node.exe 解析稳定 Node-API，无 node.lib、额外依赖或跨进程句柄。
use super::{bind, Slot};
use std::ffi::{c_char, c_void};
use std::ptr::{null, null_mut};
use std::sync::OnceLock;

type Ptr = *mut c_void;
type Callback = unsafe extern "C" fn(Ptr, Ptr) -> Ptr;
type Finalize = unsafe extern "C" fn(Ptr, Ptr, Ptr);
type Status = i32;

#[link(name = "kernel32")]
extern "system" {
    fn GetModuleHandleW(name: *const u16) -> Ptr;
    fn GetProcAddress(module: Ptr, name: *const c_char) -> Ptr;
}

struct Api {
    function: unsafe extern "C" fn(Ptr, *const c_char, usize, Callback, Ptr, *mut Ptr) -> Status,
    arguments: unsafe extern "C" fn(Ptr, Ptr, *mut usize, *mut Ptr, *mut Ptr, *mut Ptr) -> Status,
    buffer: unsafe extern "C" fn(Ptr, Ptr, *mut Ptr, *mut usize) -> Status,
    integer: unsafe extern "C" fn(Ptr, i32, *mut Ptr) -> Status,
    cleanup: unsafe extern "C" fn(Ptr, Ptr, Ptr, Finalize, Ptr, *mut Ptr) -> Status,
}

static API: OnceLock<Api> = OnceLock::new();

unsafe fn load() -> Option<Api> {
    let module = GetModuleHandleW(null());
    if module.is_null() {
        return None;
    }
    macro_rules! symbol {
        ($name:expr) => {{
            let ptr = GetProcAddress(module, $name.as_ptr());
            if ptr.is_null() { return None; }
            // 每个签名对应 node_api.h 的同名函数，Windows x64 函数指针与地址等宽。
            #[allow(clippy::missing_transmute_annotations)]
            std::mem::transmute(ptr)
        }};
    }
    Some(Api {
        function: symbol!(c"napi_create_function"),
        arguments: symbol!(c"napi_get_cb_info"),
        buffer: symbol!(c"napi_get_buffer_info"),
        integer: symbol!(c"napi_create_int32"),
        cleanup: symbol!(c"napi_add_finalizer"),
    })
}

unsafe extern "C" fn release(_: Ptr, data: Ptr, _: Ptr) {
    drop(Box::from_raw(data.cast::<Vec<Slot>>()));
}

// 每个 JS 函数独占一组句柄。只传槽号和同步缓冲区，调用方不能指定系统句柄。
unsafe extern "C" fn invoke(env: Ptr, info: Ptr) -> Ptr {
    let Some(api) = API.get() else {
        return null_mut();
    };
    let (mut arg, mut context, mut bytes) = (null_mut(), null_mut(), null_mut());
    let (mut count, mut len) = (1, 0);
    if (api.arguments)(env, info, &mut count, &mut arg, null_mut(), &mut context) != 0
        || count != 1
        || (api.buffer)(env, arg, &mut bytes, &mut len) != 0
        || bytes.is_null()
        || !(2..=65538).contains(&len)
    {
        return null_mut();
    }
    let frame = std::slice::from_raw_parts_mut(bytes.cast::<u8>(), len);
    let mut result = null_mut();
    if context.is_null() {
        let Ok(name) = std::str::from_utf8(frame) else {
            return null_mut();
        };
        let Ok(group) = bind(name) else {
            return null_mut();
        };
        let data = Box::into_raw(Box::new(group)).cast();
        if (api.function)(env, c"pipeIo".as_ptr(), 6, invoke, data, &mut result) != 0
            || (api.cleanup)(env, result, data, release, null_mut(), null_mut()) != 0
        {
            release(env, data, null_mut());
            return null_mut();
        }
        return result;
    }
    let slots = &mut *context.cast::<Vec<Slot>>();
    let op = frame[0];
    let status = if op == 0 {
        slots.clear();
        Ok(0)
    } else if let Some(slot) = slots.get_mut(frame[1] as usize) {
        match op {
            1 if len > 2 => slot.poll(&mut frame[2..]),
            2 if len > 2 => slot.send(&frame[2..]),
            3 => slot.disconnect(),
            _ => Ok(-1),
        }
    } else {
        Ok(-1)
    };
    let value = status.unwrap_or(-1);
    if value == -1 {
        slots.clear();
    }
    if (api.integer)(env, value, &mut result) != 0 {
        return null_mut();
    }
    result
}

#[no_mangle]
unsafe extern "C" fn napi_register_module_v1(env: Ptr, _: Ptr) -> Ptr {
    let Some(api) = load() else { return null_mut() };
    let _ = API.set(api);
    let mut result = null_mut();
    if (API.get().unwrap().function)(env, c"bind".as_ptr(), 4, invoke, null_mut(), &mut result) != 0
    {
        return null_mut();
    }
    result
}
