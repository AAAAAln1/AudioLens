//! AudioLens Windows APO（音频处理对象）COM DLL。
//!
//! CLSID `{A75DDA11-5248-42DC-91CD-0D22BF70B131}`。导出标准 COM 自注册入口与同进程控制 API：
//! - `DllGetClassObject` / `DllCanUnloadNow` / `DllRegisterServer` / `DllUnregisterServer`
//! - `AudioLensSetControl` / `AudioLensGetReceipt`（见 `control.h`）
//!
//! 本 DLL 仅做离线构建与模拟加载验证；真正的端点关联（INF/注册表）属于待授权的安装步骤。
mod apo;
mod control;
mod format;
mod ids;
mod rt;
mod shared;
#[cfg(test)]
mod test_util;
#[cfg(test)]
mod tests;
#[cfg(test)]
mod tests_shared;

use crate::apo::{ApoInner, AudioLensApo};
use crate::ids::*;
use std::ffi::c_void;
use std::ptr;
use std::sync::atomic::{AtomicIsize, Ordering};
use std::sync::{Arc, Mutex, OnceLock, Weak};
use windows::core::{implement, Interface, Result, GUID, HRESULT};
use windows::Win32::Foundation::BOOL;
use windows::Win32::System::Com::{IClassFactory, IClassFactory_Impl};

pub(crate) static LIVE_OBJECTS: AtomicIsize = AtomicIsize::new(0);
pub(crate) static SERVER_LOCKS: AtomicIsize = AtomicIsize::new(0);
static FACTORIES: AtomicIsize = AtomicIsize::new(0);

// ---------------------------------------------------------------------------
// 实例登记表：把同进程控制 API 收到的 IAudioProcessingObject* 映射回内部状态
// ---------------------------------------------------------------------------

type ObjectRegistry = Mutex<Vec<(usize, Weak<ApoInner>)>>;
static OBJECTS: OnceLock<ObjectRegistry> = OnceLock::new();

fn objects() -> &'static ObjectRegistry {
    OBJECTS.get_or_init(|| Mutex::new(Vec::new()))
}

pub(crate) fn register_object(key: usize, inner: &Arc<ApoInner>) {
    let mut guard = objects().lock().unwrap_or_else(|e| e.into_inner());
    guard.retain(|(k, w)| *k != key && w.strong_count() > 0);
    guard.push((key, Arc::downgrade(inner)));
}

pub(crate) fn unregister_object(key: usize) {
    let mut guard = objects().lock().unwrap_or_else(|e| e.into_inner());
    guard.retain(|(k, _)| *k != key);
}

pub(crate) fn lookup_object(key: usize) -> Option<Arc<ApoInner>> {
    let mut guard = objects().lock().unwrap_or_else(|e| e.into_inner());
    guard.retain(|(_, w)| w.strong_count() > 0);
    guard
        .iter()
        .find(|(k, _)| *k == key)
        .and_then(|(_, w)| w.upgrade())
}

// ---------------------------------------------------------------------------
// 类厂
// ---------------------------------------------------------------------------

#[implement(IClassFactory)]
struct AudioLensFactory;

impl Drop for AudioLensFactory {
    fn drop(&mut self) {
        FACTORIES.fetch_sub(1, Ordering::AcqRel);
    }
}

impl IClassFactory_Impl for AudioLensFactory_Impl {
    fn CreateInstance(
        &self,
        punkouter: Option<&windows::core::IUnknown>,
        riid: *const GUID,
        ppvobject: *mut *mut c_void,
    ) -> Result<()> {
        if ppvobject.is_null() || riid.is_null() {
            return Err(E_POINTER.into());
        }
        // SAFETY: ppvobject 非空，先写空指针以便失败时调用方安全释放。
        unsafe {
            *ppvobject = ptr::null_mut();
        }
        if punkouter.is_some() {
            return Err(CLASS_E_NOAGGREGATION.into());
        }
        let iface = apo::create_object();
        let unk: windows::core::IUnknown = iface.cast()?;
        // SAFETY: riid/ppvobject 已检查非空。
        let hr = unsafe { unk.query(riid, ppvobject) };
        if hr.is_ok() {
            Ok(())
        } else {
            Err(hr.into())
        }
    }

    fn LockServer(&self, flock: BOOL) -> Result<()> {
        if flock.0 != 0 {
            SERVER_LOCKS.fetch_add(1, Ordering::AcqRel);
        } else {
            let mut current = SERVER_LOCKS.load(Ordering::Acquire);
            loop {
                if current <= 0 {
                    break;
                }
                match SERVER_LOCKS.compare_exchange_weak(
                    current,
                    current - 1,
                    Ordering::AcqRel,
                    Ordering::Acquire,
                ) {
                    Ok(_) => break,
                    Err(actual) => current = actual,
                }
            }
        }
        Ok(())
    }
}

// ---------------------------------------------------------------------------
// 标准 COM 导出
// ---------------------------------------------------------------------------

/// DllGetClassObject：只支持 AudioLens APO 的 CLSID。
// COM 导出按约定由调用方保证指针有效，函数内逐一判空并校验后再解引用。
#[allow(clippy::not_unsafe_ptr_arg_deref)]
#[no_mangle]
pub extern "system" fn DllGetClassObject(
    rclsid: *const GUID,
    riid: *const GUID,
    ppv: *mut *mut c_void,
) -> HRESULT {
    ffi_guard(E_FAIL, || {
        if rclsid.is_null() || riid.is_null() || ppv.is_null() {
            return E_POINTER;
        }
        // SAFETY: 三个指针已检查非空。
        unsafe {
            *ppv = ptr::null_mut();
        }
        let clsid = unsafe { *rclsid };
        if clsid != CLSID_AUDIOLENS {
            return CLASS_E_CLASSNOTAVAILABLE;
        }
        FACTORIES.fetch_add(1, Ordering::AcqRel);
        let factory: IClassFactory = AudioLensFactory.into();
        let unk: windows::core::IUnknown = match factory.cast() {
            Ok(u) => u,
            Err(e) => {
                // 返回时 factory 离开作用域，其 Drop 负责递减 FACTORIES。
                return e.code();
            }
        };
        // SAFETY: unk.query 返回 AddRef 后的接口指针；失败时调用方释放我们已置空的 *ppv。
        unsafe { unk.query(riid, ppv) }
    })
}

/// DllCanUnloadNow：无存活 APO 实例且类厂未被锁定时可卸载。
#[no_mangle]
pub extern "system" fn DllCanUnloadNow() -> HRESULT {
    if LIVE_OBJECTS.load(Ordering::Acquire) <= 0
        && SERVER_LOCKS.load(Ordering::Acquire) <= 0
        && FACTORIES.load(Ordering::Acquire) <= 0
    {
        S_OK
    } else {
        S_FALSE
    }
}

/// DllRegisterServer：真实安装需要 INF/注册表与系统授权，本离线交付不执行任何系统写入。
#[no_mangle]
pub extern "system" fn DllRegisterServer() -> HRESULT {
    E_NOTIMPL
}

/// DllUnregisterServer：同上，离线交付不执行任何系统写入。
#[no_mangle]
pub extern "system" fn DllUnregisterServer() -> HRESULT {
    E_NOTIMPL
}

// ---------------------------------------------------------------------------
// 同进程控制 API（control.h）
// ---------------------------------------------------------------------------

/// 同一 DLL 实例内发送控制命令。版本必须严格递增（续租也用新版本）。
/// mode：0 直通，1 峰值 EQ，2 紧急静音；gainDb ∈ [-12, 12]；leaseMs ∈ [1, 5000]。
/// 返回 S_OK 只表示命令已被接收，实际生效需用 AudioLensGetReceipt 核对。
#[no_mangle]
pub extern "system" fn AudioLensSetControl(
    apo: *mut c_void,
    version: u32,
    mode: u32,
    gain_db: f32,
    lease_ms: u32,
) -> HRESULT {
    ffi_guard(E_FAIL, || {
        if apo.is_null() {
            return E_POINTER;
        }
        let Some(inner) = lookup_object(apo as usize) else {
            return E_INVALIDARG;
        };
        let applied = inner.applied_version.load(Ordering::Acquire);
        match inner
            .local
            .publish(version, mode, gain_db, lease_ms, applied)
        {
            Ok(()) => S_OK,
            Err(hr) => hr,
        }
    })
}

/// 读取实际生效回执。S_FALSE 表示尚无有效回执；S_OK 返回实际应用的版本、模式及
/// 锁定后首个生效帧（从 0 开始）。
// COM 导出按约定由调用方保证指针有效，函数内先全部判空再写出参。
#[allow(clippy::not_unsafe_ptr_arg_deref)]
#[no_mangle]
pub extern "system" fn AudioLensGetReceipt(
    apo: *mut c_void,
    version: *mut u32,
    mode: *mut u32,
    frame: *mut u64,
) -> HRESULT {
    ffi_guard(E_FAIL, || {
        if apo.is_null() || version.is_null() || mode.is_null() || frame.is_null() {
            return E_POINTER;
        }
        let Some(inner) = lookup_object(apo as usize) else {
            return E_INVALIDARG;
        };
        // SAFETY: 输出指针已检查非空。
        unsafe {
            *version = 0;
            *mode = 0;
            *frame = 0;
        }
        match inner.receipt.read() {
            Some(r) => {
                unsafe {
                    *version = r.version;
                    *mode = r.mode;
                    *frame = r.frame;
                }
                S_OK
            }
            None => S_FALSE,
        }
    })
}

// 让未在库外引用的宏生成类型保持可见，避免 dead_code 误报。
#[allow(dead_code)]
fn _type_anchor(_: AudioLensApo) {}
