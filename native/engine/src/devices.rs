//! 只读枚举不调用 Initialize/Start/GetService。名字只供本机按需展示，证据只用散列 ID。
use crate::{Fault, Result};
use serde::Serialize;
use sha2::{Digest, Sha256};
use std::marker::PhantomData;
use std::ptr::NonNull;
use std::rc::Rc;
use windows::core::{Error, GUID};
use windows::Win32::Devices::FunctionDiscovery::{
    PKEY_DeviceInterface_FriendlyName, PKEY_Device_EnumeratorName, PKEY_Device_FriendlyName,
    PKEY_Device_InstanceId,
};
use windows::Win32::Foundation::{ERROR_NOT_FOUND, E_ACCESSDENIED};
use windows::Win32::Media::Audio::*;
use windows::Win32::System::Com::*;

impl From<Error> for Fault {
    fn from(error: Error) -> Self {
        match error.code() {
            AUDCLNT_E_DEVICE_INVALIDATED | AUDCLNT_E_RESOURCES_INVALIDATED => Self::DeviceLost,
            hr if hr == ERROR_NOT_FOUND.to_hresult() => Self::DeviceLost,
            AUDCLNT_E_UNSUPPORTED_FORMAT | AUDCLNT_E_INVALID_DEVICE_PERIOD => Self::Unsupported,
            AUDCLNT_E_DEVICE_IN_USE | AUDCLNT_E_ENGINE_PERIODICITY_LOCKED => Self::DeviceBusy,
            E_ACCESSDENIED => Self::PermissionDenied,
            _ => Self::Internal,
        }
    }
}

// COM 引用必须在同一个初始化过的线程上创建、使用和释放。
struct Apartment(PhantomData<Rc<()>>);
impl Drop for Apartment {
    fn drop(&mut self) {
        unsafe { CoUninitialize() }
    }
}

pub struct Devices {
    api: IMMDeviceEnumerator,
    _apartment: Apartment,
}

#[derive(Debug, Serialize, Clone, Copy, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct Format {
    pub rate: u32,
    pub channels: u16,
    pub bits: u16,
    pub block_align: u16,
    pub float32: bool,
    pub channel_mask: Option<u32>,
}
impl Format {
    pub fn supported(self) -> bool {
        self.float32
            && matches!(self.channels, 1 | 2)
            && matches!(self.rate, 44100 | 48000 | 96000)
            && self.block_align == self.channels * 4
    }
}

// GetMixFormat 和 GetCurrentSharedModeEnginePeriod 均由调用者释放返回值。
pub(crate) struct Mix(NonNull<WAVEFORMATEX>);
impl Drop for Mix {
    fn drop(&mut self) {
        unsafe { CoTaskMemFree(Some(self.0.as_ptr().cast())) }
    }
}
impl Mix {
    pub fn of(client: &IAudioClient3) -> Result<Self> {
        let raw = unsafe { client.GetMixFormat()? };
        NonNull::new(raw).map(Self).ok_or(Fault::Internal)
    }
    pub fn ptr(&self) -> *const WAVEFORMATEX {
        self.0.as_ptr()
    }
    pub fn format(&self) -> Format {
        let wave = unsafe { self.0.as_ref() };
        let extended = if wave.wFormatTag == 0xfffe && wave.cbSize >= 22 {
            // WAVEFORMATEXTENSIBLE 的首成员是 WAVEFORMATEX，两者均按 1 字节对齐。
            Some(unsafe { self.0.cast::<WAVEFORMATEXTENSIBLE>().as_ref() })
        } else {
            None
        };
        const FLOAT: GUID = GUID::from_u128(0x00000003_0000_0010_8000_00aa00389b71);
        let float = wave.wFormatTag == 3 || extended.map(|ext| ext.SubFormat) == Some(FLOAT);
        Format {
            rate: wave.nSamplesPerSec,
            channels: wave.nChannels,
            bits: wave.wBitsPerSample,
            block_align: wave.nBlockAlign,
            float32: float && wave.wBitsPerSample == 32,
            channel_mask: extended.map(|ext| ext.dwChannelMask),
        }
    }
    pub fn periods(&self, client: &IAudioClient3) -> Result<Periods> {
        let mut p = Periods::default();
        unsafe {
            client.GetSharedModeEnginePeriod(
                self.ptr(),
                &mut p.default,
                &mut p.fundamental,
                &mut p.minimum,
                &mut p.maximum,
            )?;
        }
        if p.minimum == 0 || p.fundamental == 0 || !(p.minimum..=p.maximum).contains(&p.default) {
            return Err(Fault::Unsupported);
        }
        Ok(p)
    }
    pub fn current(client: &IAudioClient3) -> Result<Current> {
        let mut raw = std::ptr::null_mut();
        let mut frames = 0;
        unsafe { client.GetCurrentSharedModeEnginePeriod(&mut raw, &mut frames)? };
        let mix = NonNull::new(raw).map(Self).ok_or(Fault::Internal)?;
        if frames == 0 {
            return Err(Fault::Unsupported);
        }
        Ok(Current {
            format: mix.format(),
            frames,
        })
    }
}

#[derive(Serialize, Debug, Default, Copy, Clone)]
pub struct Periods {
    pub default: u32,
    pub fundamental: u32,
    pub minimum: u32,
    pub maximum: u32,
}

#[derive(Serialize, Debug, Clone, Copy)]
pub struct Current {
    pub format: Format,
    pub frames: u32,
}

#[derive(Serialize, Debug)]
#[serde(rename_all = "camelCase")]
pub struct Probe {
    pub mix: Format,
    pub periods: Periods,
    pub current: Option<Current>,
    pub current_error: Option<Fault>,
    pub supported: bool,
}

#[derive(Serialize, Debug)]
#[serde(rename_all = "camelCase")]
pub struct Endpoint {
    pub id: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub label: Option<String>,
    pub kind: &'static str,
    pub roles: Vec<&'static str>,
    pub probe: Option<Probe>,
    pub reason_code: Option<Fault>,
}

fn identifier(device: &IMMDevice) -> Result<String> {
    unsafe {
        let id = device.GetId()?;
        if id.is_null() {
            return Err(Fault::DeviceLost);
        }
        let text = id.to_string();
        CoTaskMemFree(Some(id.0.cast()));
        let value = text.map_err(|_| Fault::Internal)?;
        Ok(format!("{:x}", Sha256::digest(value.as_bytes())))
    }
}

fn label(device: &IMMDevice) -> Option<String> {
    unsafe {
        let store = device.OpenPropertyStore(STGM_READ).ok()?;
        Some(store.GetValue(&PKEY_Device_FriendlyName).ok()?.to_string())
    }
}

fn probe(device: &IMMDevice) -> Result<Probe> {
    let client: IAudioClient3 = unsafe { device.Activate(CLSCTX_ALL, None)? };
    let mix = Mix::of(&client)?;
    let current = Mix::current(&client);
    Ok(Probe {
        mix: mix.format(),
        periods: mix.periods(&client)?,
        current: current.ok(),
        current_error: current.err(),
        supported: mix.format().supported(),
    })
}

fn cable_input(name: &str, adapter: &str) -> bool {
    let name = name.trim().to_ascii_lowercase();
    let adapter = adapter.trim().to_ascii_lowercase();
    matches!(
        adapter.as_str(),
        "vb-audio virtual cable" | "vb-audio vb-cable"
    ) && (name == "cable input" || name == format!("cable input ({adapter})"))
}

fn hardware_output(name: &str, adapter: &str, path: &str) -> bool {
    let labels = format!("{name} {adapter}").to_ascii_lowercase();
    let path = path.to_ascii_uppercase();
    let bus = path.trim_start_matches(r"\\?\").split(['#', '\\']).next();
    !name.trim().is_empty()
        && !adapter.trim().is_empty()
        && ![
            "virtual",
            "cable",
            "fxsound",
            "voicemeeter",
            "vb-audio",
            "虚拟",
        ]
        .iter()
        .any(|s| labels.contains(s))
        && matches!(
            bus,
            Some(
                "HDAUDIO"
                    | "INTELAUDIO"
                    | "USB"
                    | "PCI"
                    | "BTHENUM"
                    | "BTHHFENUM"
                    | "BTHLEDEVICE"
                    | "BTHA2DP"
            )
        )
}

fn connected_hardware(name: &str, adapter: &str, instance: &str, enumerator: &str) -> bool {
    // 适配器实例须有完整的三段，且总线与端点报告的枚举器一致。
    let mut parts = instance.split('\\');
    let (Some(bus), Some(device), Some(unit), None) =
        (parts.next(), parts.next(), parts.next(), parts.next())
    else {
        return false;
    };
    !device.trim().is_empty()
        && !unit.trim().is_empty()
        && !bus.contains('#')
        && enumerator.eq_ignore_ascii_case(bus)
        && hardware_output(name, adapter, instance)
}

#[test]
fn rejects_renamed_virtual_outputs_and_wrong_cable_direction() {
    let driver = "VB-Audio Virtual Cable";
    assert!(cable_input("CABLE Input (VB-Audio Virtual Cable)", driver));
    assert!(!cable_input("CABLE Output", driver));
    assert!(!cable_input("CABLE Input", "Unrelated"));
    assert!(hardware_output(
        "Headphones",
        "Realtek",
        r"\\?\HDAUDIO#FUNC_01"
    ));
    assert!(!hardware_output("Speakers", "Driver", r"\\?\ROOT#MEDIA"));
    assert!(!hardware_output("Speakers", driver, r"\\?\USB#Audio"));
    assert!(!cable_input(
        "CABLE In 16ch (VB-Audio Virtual Cable)",
        driver
    ));
    assert!(!connected_hardware(
        "虚拟耳机",
        "Driver",
        r"USB\Audio\1",
        "USB"
    ));
}

#[test]
fn output_requires_connected_hardware_instance_and_consistent_bus() {
    let accepts = |instance, bus| connected_hardware("Headphones", "Realtek", instance, bus);
    assert!(accepts(r"HDAUDIO\FUNC_01\1", "HDAUDIO"));
    assert!(accepts(r"INTELAUDIO\FUNC_01\2", "intelaudio"));
    assert!(accepts(r"USB\VID_1234\3", "USB"));
    assert!(!accepts(r"INTELAUDIO\FUNC_01\2", "ROOT"));
    assert!(!accepts(r"INTELAUDIO\FUNC_01\2", ""));
    assert!(!accepts(r"USB#ROOT\MEDIA\1", "USB#ROOT"));
    for id in [
        r"ROOT\MEDIA\0003",
        r"SWD\MMDEVAPI\{endpoint}",
        r"ROOT\INTELAUDIO\1",
        r"USB\Audio",
        r"USB\\1",
        r"USB\Audio\",
        r"USB\Audio\1\2",
        r"{0.0.0.00000000}.{opaque}",
    ] {
        assert!(!accepts(id, id.split('\\').next().unwrap()), "{id}");
    }
}

impl Devices {
    pub fn new() -> Result<Self> {
        unsafe {
            CoInitializeEx(None, COINIT_MULTITHREADED).ok()?;
            let apartment = Apartment(PhantomData);
            let api = CoCreateInstance(&MMDeviceEnumerator, None, CLSCTX_ALL)?;
            Ok(Self {
                api,
                _apartment: apartment,
            })
        }
    }
    fn default_id(&self, flow: EDataFlow, role: ERole) -> Result<String> {
        identifier(&unsafe { self.api.GetDefaultAudioEndpoint(flow, role)? })
    }
    /// 仅查询播放端点，不激活音频客户端。
    pub fn render_default(&self, role: ERole) -> Result<String> {
        self.default_id(eRender, role)
    }

    pub fn active_render(&self, key: &str) -> Result<IMMDevice> {
        let endpoints = unsafe { self.api.EnumAudioEndpoints(eRender, DEVICE_STATE_ACTIVE)? };
        for i in 0..unsafe { endpoints.GetCount()? } {
            let device = unsafe { endpoints.Item(i)? };
            if identifier(&device)? == key {
                return Ok(device);
            }
        }
        Err(Fault::DeviceLost)
    }

    fn connected_instance(&self, endpoint: &IMMDevice) -> Result<String> {
        unsafe {
            let topology: IDeviceTopology = endpoint.Activate(CLSCTX_ALL, None)?;
            let raw = topology.GetConnector(0)?.GetDeviceIdConnectedTo()?;
            if raw.is_null() {
                return Err(Fault::Unsupported);
            }
            // 连接器返回不透明的 MMDevice ID，须以它查找适配器，不能解析其文本或按名称猜测。
            let linked = self.api.GetDevice(windows::core::PCWSTR(raw.0));
            CoTaskMemFree(Some(raw.0.cast()));
            let store = linked?.OpenPropertyStore(STGM_READ)?;
            Ok(store.GetValue(&PKEY_Device_InstanceId)?.to_string())
        }
    }

    pub fn adapter_name(&self, id: &str) -> Option<String> {
        let device = self.active_render(id).ok()?;
        let store = unsafe { device.OpenPropertyStore(STGM_READ).ok()? };
        Some(unsafe { store.GetValue(&PKEY_DeviceInterface_FriendlyName).ok()? }.to_string())
    }

    // 仅在原输出端点已失效时调用。优先同一适配器上的扬声器，避免切到显示器等副设备。
    pub fn replacement_output(
        &self,
        old: &str,
        source: &str,
        mic: Option<&str>,
        preferred_adapter: &str,
    ) -> Option<String> {
        let endpoints = unsafe { self.api.EnumAudioEndpoints(eRender, DEVICE_STATE_ACTIVE).ok()? };
        let count = unsafe { endpoints.GetCount().ok()? };
        let mut candidates = Vec::new();
        for index in 0..count {
            let Ok(device) = (unsafe { endpoints.Item(index) }) else { continue };
            let Ok(id) = identifier(&device) else { continue };
            if id == old || id == source || Some(id.as_str()) == mic {
                continue;
            }
            let Ok(info) = probe(&device) else { continue };
            if !info.supported || info.current.is_none() || info.current_error.is_some() {
                continue;
            }
            let Some(name) = label(&device) else { continue };
            let Ok(store) = (unsafe { device.OpenPropertyStore(STGM_READ) }) else { continue };
            let Ok(adapter_value) =
                (unsafe { store.GetValue(&PKEY_DeviceInterface_FriendlyName) })
            else {
                continue;
            };
            let Ok(bus_value) = (unsafe { store.GetValue(&PKEY_Device_EnumeratorName) }) else {
                continue;
            };
            let adapter = adapter_value.to_string();
            let bus = bus_value.to_string();
            let Ok(instance) = self.connected_instance(&device) else { continue };
            if !connected_hardware(&name, &adapter, &instance, &bus) {
                continue;
            }
            let same_adapter =
                !preferred_adapter.is_empty() && adapter.eq_ignore_ascii_case(preferred_adapter);
            let lower = name.to_ascii_lowercase();
            let speaker = lower.contains("扬声器") || lower.contains("speaker");
            candidates.push((same_adapter, speaker, id));
        }
        candidates.sort_by(|a, b| b.0.cmp(&a.0).then_with(|| b.1.cmp(&a.1)));
        candidates.into_iter().next().map(|(_, _, id)| id)
    }

    /// 只接受可核实的 VB-CABLE 播放入口和连接到硬件总线的独立输出。
    pub fn verify_takeover(&self, source: &str, output: &str) -> Result<[String; 3]> {
        let defaults = [
            self.render_default(eConsole)?,
            self.render_default(eMultimedia)?,
            self.render_default(eCommunications)?,
        ];
        if source == output || defaults.iter().any(|id| id == source) {
            return Err(Fault::RevisionConflict);
        }
        for id in [source, output] {
            let device = self.active_render(id)?;
            let info = probe(&device)?;
            if !info.supported || info.current.is_none() || info.current_error.is_some() {
                return Err(Fault::Unsupported);
            }
            let name = label(&device).ok_or(Fault::Unsupported)?;
            let store = unsafe { device.OpenPropertyStore(STGM_READ)? };
            let adapter =
                unsafe { store.GetValue(&PKEY_DeviceInterface_FriendlyName)? }.to_string();
            if id == source {
                if !cable_input(&name, &adapter) {
                    return Err(Fault::Unsupported);
                }
            } else {
                let instance = self.connected_instance(&device)?;
                let bus = unsafe { store.GetValue(&PKEY_Device_EnumeratorName)? }.to_string();
                if !connected_hardware(&name, &adapter, &instance, &bus) {
                    return Err(Fault::Unsupported);
                }
            }
        }
        Ok(defaults)
    }

    pub fn enumerator(&self) -> &IMMDeviceEnumerator {
        &self.api
    }

    pub fn list(&self, names: bool) -> Result<Vec<Endpoint>> {
        let mut devices = Vec::new();
        for (flow, kind) in [(eRender, "audiooutput"), (eCapture, "audioinput")] {
            let defaults = [
                (eConsole, "console"),
                (eMultimedia, "multimedia"),
                (eCommunications, "communications"),
            ]
            .map(|(role, name)| (self.default_id(flow, role).ok(), name));
            let endpoints = unsafe { self.api.EnumAudioEndpoints(flow, DEVICE_STATE_ACTIVE)? };
            for i in 0..unsafe { endpoints.GetCount()? } {
                let device = unsafe { endpoints.Item(i)? };
                let id = identifier(&device)?;
                let roles = defaults
                    .iter()
                    .filter_map(|(key, name)| (key.as_ref() == Some(&id)).then_some(*name))
                    .collect();
                let info = probe(&device);
                let reason_code = match &info {
                    Err(error) => Some(*error),
                    Ok(p) if !p.supported => Some(Fault::Unsupported),
                    _ => None,
                };
                devices.push(Endpoint {
                    id,
                    label: if names { label(&device) } else { None },
                    kind,
                    roles,
                    probe: info.ok(),
                    reason_code,
                });
            }
        }
        Ok(devices)
    }
    pub(crate) fn client(&self, flow: EDataFlow, id: &str) -> Result<IAudioClient3> {
        let endpoints = unsafe { self.api.EnumAudioEndpoints(flow, DEVICE_STATE_ACTIVE)? };
        for i in 0..unsafe { endpoints.GetCount()? } {
            let device = unsafe { endpoints.Item(i)? };
            if identifier(&device)? == id {
                return Ok(unsafe { device.Activate(CLSCTX_ALL, None)? });
            }
        }
        Err(Fault::DeviceLost)
    }
}
