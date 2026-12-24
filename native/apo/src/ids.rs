//! AudioLens APO 的 CLSID、控制模式和公共常量。与 `control.h` 保持一致。
use windows::core::{GUID, HRESULT};

/// {A75DDA11-5248-42DC-91CD-0D22BF70B131}
pub const CLSID_AUDIOLENS: GUID = GUID::from_u128(0xA75DDA11_5248_42DC_91CD_0D22BF70B131);

/// 控制模式：0 直通，1 峰值 EQ，2 紧急静音。
pub const MODE_PASSTHROUGH: u32 = 0;
pub const MODE_PEAK_EQ: u32 = 1;
pub const MODE_MUTE: u32 = 2;

pub const GAIN_MIN_DB: f32 = -12.0;
pub const GAIN_MAX_DB: f32 = 12.0;
pub const LEASE_MIN_MS: u32 = 1;
pub const LEASE_MAX_MS: u32 = 5000;

pub const S_OK: HRESULT = HRESULT(0);
pub const S_FALSE: HRESULT = HRESULT(1);
pub const E_NOTIMPL: HRESULT = HRESULT(0x80004001u32 as i32);
pub const E_FAIL: HRESULT = HRESULT(0x80004005u32 as i32);
pub const E_POINTER: HRESULT = HRESULT(0x80004003u32 as i32);
pub const E_INVALIDARG: HRESULT = HRESULT(0x80070057u32 as i32);
pub const E_OUTOFMEMORY: HRESULT = HRESULT(0x8007000Eu32 as i32);
pub const CLASS_E_NOAGGREGATION: HRESULT = HRESULT(0x80040110u32 as i32);
pub const CLASS_E_CLASSNOTAVAILABLE: HRESULT = HRESULT(0x80040111u32 as i32);

/// 紧急静音实际模式标记（写回共享块 actual_flags）。
pub const ACTUAL_FLAG_LEASE_ACTIVE: u32 = 1 << 0;
pub const ACTUAL_FLAG_EMERGENCY_LATCHED: u32 = 1 << 1;
pub const ACTUAL_FLAG_SHARED_ATTACHED: u32 = 1 << 2;
pub const ACTUAL_FLAG_FAULT: u32 = 1 << 3;

/// 防 panic 跨越 FFI 边界：任何内部异常都转换为默认值。
pub(crate) fn ffi_guard<T>(default: T, f: impl FnOnce() -> T) -> T {
    match std::panic::catch_unwind(std::panic::AssertUnwindSafe(f)) {
        Ok(value) => value,
        Err(_) => default,
    }
}
