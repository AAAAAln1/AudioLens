use super::{Fault, Result, Role};
use std::ffi::c_void;
use std::sync::atomic::{AtomicU64, Ordering};
use windows::core::{IUnknown, IUnknown_Vtbl, Interface, GUID, HRESULT, PCWSTR};
use windows::Win32::Foundation::{E_NOINTERFACE, E_POINTER, S_OK};
use windows::Win32::Media::Audio::*;
use windows::Win32::UI::Shell::PropertiesSystem::PROPERTYKEY;

static REVISIONS: [AtomicU64; 2] = [AtomicU64::new(0), AtomicU64::new(0)];

pub(super) fn revision(role: Role) -> u64 {
    REVISIONS[role as usize].load(Ordering::SeqCst)
}

// 单命令进程只注册一次。对象和计数器均为静态存储，注销后的在途回调也不会悬空。
static CLIENT: &IMMNotificationClient_Vtbl = &IMMNotificationClient_Vtbl {
    base__: IUnknown_Vtbl {
        QueryInterface: query,
        AddRef: retain,
        Release: release,
    },
    OnDeviceStateChanged: state,
    OnDeviceAdded: device,
    OnDeviceRemoved: device,
    OnPropertyValueChanged: property,
    OnDefaultDeviceChanged: changed,
};

unsafe extern "system" fn query(
    this: *mut c_void,
    iid: *const GUID,
    out: *mut *mut c_void,
) -> HRESULT {
    if out.is_null() || iid.is_null() {
        return E_POINTER;
    }
    if *iid == IUnknown::IID || *iid == IMMNotificationClient::IID {
        *out = this;
        retain(this);
        S_OK
    } else {
        *out = std::ptr::null_mut();
        E_NOINTERFACE
    }
}
unsafe extern "system" fn retain(_: *mut c_void) -> u32 {
    2
}
unsafe extern "system" fn release(_: *mut c_void) -> u32 {
    1
}
unsafe extern "system" fn state(_: *mut c_void, _: PCWSTR, _: DEVICE_STATE) -> HRESULT {
    S_OK
}
unsafe extern "system" fn device(_: *mut c_void, _: PCWSTR) -> HRESULT {
    S_OK
}
unsafe extern "system" fn property(_: *mut c_void, _: PCWSTR, _: PROPERTYKEY) -> HRESULT {
    S_OK
}
unsafe extern "system" fn changed(
    _: *mut c_void,
    flow: EDataFlow,
    role: ERole,
    _: PCWSTR,
) -> HRESULT {
    if flow == eRender {
        for key in [Role::Console, Role::Media] {
            if role == key.native() {
                REVISIONS[key as usize].fetch_add(1, Ordering::SeqCst);
            }
        }
    }
    S_OK
}

pub(super) struct Watch<'a>(&'a IMMDeviceEnumerator, IMMNotificationClient);
impl<'a> Watch<'a> {
    pub(super) fn register(api: &'a IMMDeviceEnumerator) -> Result<Self> {
        unsafe {
            let client =
                IMMNotificationClient::from_raw(std::ptr::addr_of!(CLIENT).cast_mut().cast());
            api.RegisterEndpointNotificationCallback(&client)
                .map_err(|_| Fault::Unsupported)?;
            Ok(Self(api, client))
        }
    }
}
impl Drop for Watch<'_> {
    fn drop(&mut self) {
        unsafe {
            let _ = self.0.UnregisterEndpointNotificationCallback(&self.1);
        }
    }
}
