//! 离线 DLL 测试共用辅助：导出解析、测试媒体类型、锁定/处理调用与信号工具。
#![allow(dead_code)]
use std::ffi::c_void;
use std::mem::ManuallyDrop;
use windows::core::{implement, Interface, Result, GUID, HRESULT, PCSTR};
use windows::Win32::Foundation::{BOOL, FARPROC, HMODULE};
use windows::Win32::Media::Audio::Apo::*;
use windows::Win32::Media::Audio::WAVEFORMATEX;
use windows::Win32::System::LibraryLoader::GetProcAddress;

pub const CLSID_AUDIOLENS: GUID = GUID::from_u128(0xA75DDA11_5248_42DC_91CD_0D22BF70B131);
pub const S_OK: HRESULT = HRESULT(0);
pub const S_FALSE: HRESULT = HRESULT(1);
pub const E_INVALIDARG: HRESULT = HRESULT(0x80070057u32 as i32);
pub const E_POINTER: HRESULT = HRESULT(0x80004003u32 as i32);
pub const E_NOTIMPL: HRESULT = HRESULT(0x80004001u32 as i32);
pub const CLASS_E_CLASSNOTAVAILABLE: HRESULT = HRESULT(0x80040111u32 as i32);

pub type DllGetClassObjectFn =
    unsafe extern "system" fn(*const GUID, *const GUID, *mut *mut c_void) -> HRESULT;
pub type DllCanUnloadNowFn = unsafe extern "system" fn() -> HRESULT;
pub type DllRegisterServerFn = unsafe extern "system" fn() -> HRESULT;
pub type SetControlFn = unsafe extern "system" fn(*mut c_void, u32, u32, f32, u32) -> HRESULT;
pub type GetReceiptFn =
    unsafe extern "system" fn(*mut c_void, *mut u32, *mut u32, *mut u64) -> HRESULT;

#[repr(C)]
pub struct InitBase {
    pub cb_size: u32,
    pub clsid: GUID,
}

pub fn as_bytes(d: &InitBase) -> &[u8] {
    // SAFETY: InitBase 为 20 字节 POD。
    unsafe { std::slice::from_raw_parts(d as *const InitBase as *const u8, 20) }
}

pub unsafe fn resolve<T: Copy>(module: HMODULE, name: &str) -> T {
    let c = std::ffi::CString::new(name).unwrap();
    let p: FARPROC = GetProcAddress(module, PCSTR(c.as_ptr() as *const u8));
    assert!(p.is_some(), "DLL 缺少导出 {name}");
    std::mem::transmute_copy(&p.unwrap())
}

#[implement(IAudioMediaType)]
pub struct TestMediaType {
    format: WAVEFORMATEX,
}

impl IAudioMediaType_Impl for TestMediaType_Impl {
    fn IsCompressedFormat(&self) -> Result<BOOL> {
        Ok(BOOL(0))
    }

    fn IsEqual(&self, other: Option<&IAudioMediaType>) -> Result<u32> {
        let Some(other) = other else { return Ok(1) };
        // SAFETY: 另一媒体类型由调用方保证有效。
        let p = unsafe { other.GetAudioFormat() };
        if p.is_null() {
            return Ok(1);
        }
        // SAFETY: GetAudioFormat 返回有效 WAVEFORMATEX（packed，需非对齐读取）。
        let a = unsafe { p.read_unaligned() };
        let b = self.format;
        let same = a.wFormatTag == b.wFormatTag
            && a.nChannels == b.nChannels
            && a.nSamplesPerSec == b.nSamplesPerSec
            && a.nAvgBytesPerSec == b.nAvgBytesPerSec
            && a.nBlockAlign == b.nBlockAlign
            && a.wBitsPerSample == b.wBitsPerSample;
        Ok(if same { 0 } else { 1 })
    }

    fn GetAudioFormat(&self) -> *mut WAVEFORMATEX {
        &self.format as *const WAVEFORMATEX as *mut WAVEFORMATEX
    }

    fn GetUncompressedAudioFormat(&self, out: *mut UNCOMPRESSEDAUDIOFORMAT) -> Result<()> {
        if out.is_null() {
            return Err(E_POINTER.into());
        }
        let f = self.format;
        let v = UNCOMPRESSEDAUDIOFORMAT {
            guidFormatType: GUID::from_u128(0x0000_0003_0000_0010_8000_00AA_0038_9B71),
            dwSamplesPerFrame: u32::from(f.nChannels),
            dwBytesPerSampleContainer: 4,
            dwValidBitsPerSample: u32::from(f.wBitsPerSample),
            fFramesPerSecond: f.nSamplesPerSec as f32,
            dwChannelMask: if f.nChannels == 1 { 4 } else { 3 },
        };
        // SAFETY: out 非空。
        unsafe { out.write(v) };
        Ok(())
    }
}

pub fn media(rate: u32, channels: u16, tag: u16, bits: u16) -> IAudioMediaType {
    let align = channels * (bits / 8);
    TestMediaType {
        format: WAVEFORMATEX {
            wFormatTag: tag,
            nChannels: channels,
            nSamplesPerSec: rate,
            nAvgBytesPerSec: rate * u32::from(align),
            nBlockAlign: align,
            wBitsPerSample: bits,
            cbSize: 0,
        },
    }
    .into()
}

pub fn descriptor(mt: &IAudioMediaType, max_frames: u32) -> APO_CONNECTION_DESCRIPTOR {
    APO_CONNECTION_DESCRIPTOR {
        Type: APO_CONNECTION_BUFFER_TYPE_ALLOCATED,
        pBuffer: 0,
        u32MaxFrameCount: max_frames,
        pFormat: ManuallyDrop::new(Some(mt.clone())),
        u32Signature: 0,
    }
}

pub fn lock_ok(apo: &IAudioProcessingObject, mt: &IAudioMediaType, max_frames: u32) {
    let cfg: IAudioProcessingObjectConfiguration = apo.cast().unwrap();
    let desc = descriptor(mt, max_frames);
    let p: *const APO_CONNECTION_DESCRIPTOR = &desc;
    // SAFETY: 描述符在调用期间有效。
    unsafe { cfg.LockForProcess(&[p], &[p]).unwrap() };
}

pub fn process(
    rt: &IAudioProcessingObjectRT,
    input: &[f32],
    output: &mut [f32],
    frames: u32,
    flags: APO_BUFFER_FLAGS,
) -> APO_CONNECTION_PROPERTY {
    let inp = APO_CONNECTION_PROPERTY {
        pBuffer: input.as_ptr() as usize,
        u32ValidFrameCount: frames,
        u32BufferFlags: flags,
        u32Signature: 0,
    };
    let mut outp = APO_CONNECTION_PROPERTY {
        pBuffer: output.as_mut_ptr() as usize,
        u32ValidFrameCount: 0,
        u32BufferFlags: BUFFER_INVALID,
        u32Signature: 0,
    };
    let pin: *const APO_CONNECTION_PROPERTY = &inp;
    let mut pout: *mut APO_CONNECTION_PROPERTY = &mut outp;
    // SAFETY: 缓冲区覆盖 frames 帧交错样本。
    unsafe { rt.APOProcess(1, &pin, 1, &mut pout) };
    outp
}

pub fn sine_interleaved(
    rate: u32,
    channels: usize,
    freq: f32,
    amp: f32,
    start: usize,
    frames: usize,
) -> Vec<f32> {
    let mut buf = vec![0.0f32; frames * channels];
    for i in 0..frames {
        let s = amp * (2.0 * std::f32::consts::PI * freq * (start + i) as f32 / rate as f32).sin();
        for ch in 0..channels {
            buf[i * channels + ch] = if ch == 0 { s } else { -s };
        }
    }
    buf
}

pub fn rms(x: &[f32]) -> f64 {
    (x.iter().map(|v| f64::from(*v) * f64::from(*v)).sum::<f64>() / x.len() as f64).sqrt()
}
