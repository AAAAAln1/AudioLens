use super::{Backend, Role};
use audiolens_engine::{devices::Devices, Fault, Result};
use std::ffi::c_void;
use windows::core::{self as windows_core, IUnknown_Vtbl, Interface, GUID, HRESULT, PCWSTR};
use windows::Win32::Media::Audio::{eConsole, eMultimedia, ERole};
use windows::Win32::System::Com::{CoCreateInstance, CoTaskMemFree, CLSCTX_INPROC_SERVER};

mod notifications;

// Windows 未公开的 IPolicyConfig。只接受这一对 CLSID/IID，不尝试其他 ABI。
const CLIENT: GUID = GUID::from_u128(0x870af99c_171d_4f9e_af0d_e63df40c2bc9);
#[repr(transparent)]
#[derive(Clone)]
struct IPolicyConfig(windows_core::IUnknown);
unsafe impl Interface for IPolicyConfig {
    type Vtable = PolicyTable;
    const IID: GUID = GUID::from_u128(0xf8679f50_850a_41cf_9c72_430f290290c8);
}
#[repr(C)]
struct PolicyTable {
    base: IUnknown_Vtbl,
    // GetMixFormat 至 SetPropertyValue 共十项，均不可调用。
    unused: [usize; 10],
    set_default: unsafe extern "system" fn(*mut c_void, PCWSTR, ERole) -> HRESULT,
}

impl Role {
    pub(super) fn native(self) -> ERole {
        match self {
            Self::Console => eConsole,
            Self::Media => eMultimedia,
        }
    }
}

pub(super) struct Policy<'a> {
    devices: &'a Devices,
    client: IPolicyConfig,
    _watch: notifications::Watch<'a>,
}

impl<'a> Policy<'a> {
    pub(super) fn new(devices: &'a Devices) -> Result<Self> {
        let client = unsafe { CoCreateInstance(&CLIENT, None, CLSCTX_INPROC_SERVER) }
            .map_err(|_| Fault::Unsupported)?;
        let watch = notifications::Watch::register(devices.enumerator())?;
        Ok(Self {
            devices,
            client,
            _watch: watch,
        })
    }
}

impl Backend for Policy<'_> {
    fn read(&self, role: Role) -> Result<String> {
        self.devices.render_default(role.native())
    }

    fn available(&self, id: &str) -> Result<()> {
        self.devices.active_render(id).map(drop)
    }

    fn revision(&self, role: Role) -> u64 {
        notifications::revision(role)
    }

    fn write(&self, role: Role, expected: &str, id: &str, revision: u64) -> Result<()> {
        let endpoint = self.devices.active_render(id)?;
        // 枚举可能耗时，故紧贴写入再次读回，拒绝覆盖并发改动。
        if self.read(role)? != expected || self.revision(role) != revision {
            return Err(Fault::RevisionConflict);
        }
        unsafe {
            let raw = endpoint.GetId()?;
            if raw.is_null() {
                return Err(Fault::DeviceLost);
            }
            let result = (self.client.vtable().set_default)(
                self.client.as_raw(),
                PCWSTR(raw.0),
                role.native(),
            );
            CoTaskMemFree(Some(raw.0.cast()));
            result.ok().map_err(|_| Fault::Unsupported)
        }
    }

    fn receipt(&self, role: Role, before: u64) -> Result<u64> {
        // 同一系统写入可能触发一条或成组通知；等通知静默后再记录本次写入的修订号。
        let started = std::time::Instant::now();
        let mut last = before;
        let mut changed = None;
        loop {
            let now = self.revision(role);
            if now < last {
                return Err(Fault::RevisionConflict);
            }
            if now != last {
                last = now;
                changed = Some(std::time::Instant::now());
            }
            if changed.is_some_and(|at| at.elapsed() >= std::time::Duration::from_millis(40)) {
                return Ok(last);
            }
            if started.elapsed() >= std::time::Duration::from_secs(1) {
                return if changed.is_some() {
                    Err(Fault::RevisionConflict)
                } else {
                    Err(Fault::Timeout)
                };
            }
            std::thread::sleep(std::time::Duration::from_millis(10));
        }
    }
}
