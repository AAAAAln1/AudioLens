//! 单测共用辅助：构造 COM 对象、媒体类型、锁定描述符与处理调用。
use crate::format::{make_media_type, FormatInfo};
use crate::ids::*;
use std::mem::ManuallyDrop;
use windows::core::{Interface, GUID, HRESULT};
use windows::Win32::Media::Audio::Apo::*;

#[repr(C)]
pub(crate) struct InitBase {
    pub(crate) cb_size: u32,
    pub(crate) clsid: GUID,
}

pub(crate) fn init_data(cb_size: u32, clsid: GUID) -> InitBase {
    InitBase { cb_size, clsid }
}

pub(crate) fn as_bytes(d: &InitBase) -> &[u8] {
    // SAFETY: InitBase 为 20 字节 POD，按字节传给 Initialize。
    unsafe { std::slice::from_raw_parts(d as *const InitBase as *const u8, 20) }
}

pub(crate) fn initialized_apo() -> IAudioProcessingObject {
    let apo = crate::apo::create_object();
    let data = init_data(20, CLSID_AUDIOLENS);
    // SAFETY: 有效接口指针与 20 字节 APOInitBaseStruct。
    unsafe { apo.Initialize(as_bytes(&data)).unwrap() };
    apo
}

pub(crate) fn media(info: FormatInfo) -> IAudioMediaType {
    make_media_type(info)
}

pub(crate) fn descriptor(mt: &IAudioMediaType, max_frames: u32) -> APO_CONNECTION_DESCRIPTOR {
    APO_CONNECTION_DESCRIPTOR {
        Type: APO_CONNECTION_BUFFER_TYPE_ALLOCATED,
        pBuffer: 0,
        u32MaxFrameCount: max_frames,
        pFormat: ManuallyDrop::new(Some(mt.clone())),
        u32Signature: 0,
    }
}

pub(crate) fn lock_ok(apo: &IAudioProcessingObject, info: FormatInfo, max_frames: u32) {
    let cfg: IAudioProcessingObjectConfiguration = apo.cast().unwrap();
    let mt = media(info);
    let desc = descriptor(&mt, max_frames);
    let p: *const APO_CONNECTION_DESCRIPTOR = &desc;
    // SAFETY: 描述符与媒体类型在调用期间存活。
    unsafe { cfg.LockForProcess(&[p], &[p]).unwrap() };
}

pub(crate) fn process(
    apo: &IAudioProcessingObject,
    input: &[f32],
    output: &mut [f32],
    frames: u32,
    flags: APO_BUFFER_FLAGS,
) -> APO_CONNECTION_PROPERTY {
    let rt: IAudioProcessingObjectRT = apo.cast().unwrap();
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
    // SAFETY: 缓冲区按声道交错且长度覆盖 frames。
    unsafe { rt.APOProcess(1, &pin, 1, &mut pout) };
    outp
}

pub(crate) fn set_control(
    apo: &IAudioProcessingObject,
    version: u32,
    mode: u32,
    gain: f32,
    lease: u32,
) -> HRESULT {
    crate::AudioLensSetControl(apo.as_raw(), version, mode, gain, lease)
}

pub(crate) fn receipt(apo: &IAudioProcessingObject) -> Option<(u32, u32, u64)> {
    let (mut v, mut m, mut f) = (0u32, 0u32, 0u64);
    let hr = crate::AudioLensGetReceipt(apo.as_raw(), &mut v, &mut m, &mut f);
    if hr == S_OK {
        Some((v, m, f))
    } else {
        assert_eq!(hr, S_FALSE);
        None
    }
}

pub(crate) fn rms(x: &[f32]) -> f64 {
    (x.iter().map(|v| f64::from(*v) * f64::from(*v)).sum::<f64>() / x.len() as f64).sqrt()
}

pub(crate) fn sine_interleaved(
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
