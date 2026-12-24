//! 输入/输出格式协商：仅接受 32-bit float、44.1/48/96 kHz、单声道/双声道。
//! 其他格式（PCM16、其他采样率、多声道、非 float 扩展子类型等）一律明确拒绝。
use crate::ids::ffi_guard;
use windows::core::{Result, GUID, HRESULT};
use windows::Win32::Foundation::BOOL;
use windows::Win32::Media::Audio::Apo::{
    IAudioMediaType, IAudioMediaType_Impl, APOERR_FORMAT_NOT_SUPPORTED, UNCOMPRESSEDAUDIOFORMAT,
};
use windows::Win32::Media::Audio::WAVEFORMATEX;

pub const WAVE_FORMAT_IEEE_FLOAT: u16 = 3;
pub const WAVE_FORMAT_EXTENSIBLE: u16 = 0xFFFE;
/// KSDATAFORMAT_SUBTYPE_IEEE_FLOAT
pub const KSDATAFORMAT_SUBTYPE_IEEE_FLOAT: GUID =
    GUID::from_u128(0x0000_0003_0000_0010_8000_00aa_0038_9b71);
pub const ALLOWED_RATES: [u32; 3] = [44_100, 48_000, 96_000];

/// 协商后的格式描述。
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct FormatInfo {
    pub rate: u32,
    pub channels: u16,
}

impl FormatInfo {
    pub fn block_align(&self) -> u16 {
        self.channels * 4
    }
    pub fn avg_bytes_per_sec(&self) -> u32 {
        self.rate * u32::from(self.block_align())
    }
    pub fn channel_mask(&self) -> u32 {
        if self.channels == 1 {
            0x4 // SPEAKER_FRONT_CENTER
        } else {
            0x3 // SPEAKER_FRONT_LEFT | SPEAKER_FRONT_RIGHT
        }
    }
}

/// 解析 WAVEFORMATEX（含 WAVEFORMATEXTENSIBLE 的 IEEE float 子类型）。
pub fn parse_waveformat(fmt: *const WAVEFORMATEX) -> Option<FormatInfo> {
    if fmt.is_null() {
        return None;
    }
    // SAFETY: 调用方保证 fmt 指向至少 18 字节的有效 WAVEFORMATEX。
    let raw = unsafe { std::ptr::read_unaligned(fmt) };
    let tag = raw.wFormatTag;
    let channels = raw.nChannels;
    let rate = raw.nSamplesPerSec;
    let bits = raw.wBitsPerSample;
    let block_align = raw.nBlockAlign;
    let avg = raw.nAvgBytesPerSec;
    let cb_size = raw.cbSize;
    if bits != 32
        || !(channels == 1 || channels == 2)
        || !ALLOWED_RATES.contains(&rate)
        || block_align != channels * 4
    {
        return None;
    }
    if avg != 0 && avg != rate * u32::from(block_align) {
        return None;
    }
    match tag {
        WAVE_FORMAT_IEEE_FLOAT => {
            // 纯 IEEE float：cbSize 必须为 0 或未能附加 PCM 扩展的附加数据。
            if cb_size != 0 {
                return None;
            }
            Some(FormatInfo { rate, channels })
        }
        WAVE_FORMAT_EXTENSIBLE => {
            if cb_size < 22 {
                return None;
            }
            // SAFETY: cbSize >= 22 表示至少存在 WAVEFORMATEXTENSIBLE（40 字节）。
            let valid_bits =
                unsafe { std::ptr::read_unaligned(fmt.cast::<u8>().add(18).cast::<u16>()) };
            let subformat =
                unsafe { std::ptr::read_unaligned(fmt.cast::<u8>().add(24).cast::<GUID>()) };
            if valid_bits != 32 || subformat != KSDATAFORMAT_SUBTYPE_IEEE_FLOAT {
                return None;
            }
            Some(FormatInfo { rate, channels })
        }
        _ => None,
    }
}

/// 从 `IAudioMediaType` 读取并校验格式。
pub fn parse_media_type(media_type: &IAudioMediaType) -> Option<FormatInfo> {
    // SAFETY: GetAudioFormat 返回 APO 媒体类型内部的有效指针；空指针在 parse_waveformat 处理。
    let fmt = unsafe { media_type.GetAudioFormat() };
    parse_waveformat(fmt)
}

/// 生成 AudioLens 自己的 IAudioMediaType（用于 IsInputFormatSupported / IsOutputFormatSupported 返回）。
pub fn make_media_type(info: FormatInfo) -> IAudioMediaType {
    AudioLensMediaType::new(info).into()
}

#[windows_core::implement(IAudioMediaType)]
pub struct AudioLensMediaType {
    format: WAVEFORMATEX,
}

impl AudioLensMediaType {
    fn new(info: FormatInfo) -> Self {
        Self {
            format: WAVEFORMATEX {
                wFormatTag: WAVE_FORMAT_IEEE_FLOAT,
                nChannels: info.channels,
                nSamplesPerSec: info.rate,
                nAvgBytesPerSec: info.avg_bytes_per_sec(),
                nBlockAlign: info.block_align(),
                wBitsPerSample: 32,
                cbSize: 0,
            },
        }
    }
}

impl IAudioMediaType_Impl for AudioLensMediaType_Impl {
    fn IsCompressedFormat(&self) -> Result<BOOL> {
        Ok(BOOL(0))
    }

    fn IsEqual(&self, piaudiotype: Option<&IAudioMediaType>) -> Result<u32> {
        ffi_guard(Err(HRESULT(0x80004005u32 as i32).into()), || {
            let Some(other) = piaudiotype else {
                return Ok(1);
            };
            let other_fmt = unsafe { other.GetAudioFormat() };
            let Some(other_info) = parse_waveformat(other_fmt) else {
                return Ok(1);
            };
            let mine = parse_waveformat(&self.format as *const WAVEFORMATEX);
            match mine {
                Some(info) if info == other_info => Ok(0),
                _ => Ok(1),
            }
        })
    }

    fn GetAudioFormat(&self) -> *mut WAVEFORMATEX {
        &self.format as *const WAVEFORMATEX as *mut WAVEFORMATEX
    }

    fn GetUncompressedAudioFormat(
        &self,
        puncompressedaudioformat: *mut UNCOMPRESSEDAUDIOFORMAT,
    ) -> Result<()> {
        if puncompressedaudioformat.is_null() {
            return Err(HRESULT(0x80004003u32 as i32).into());
        }
        let info = FormatInfo {
            rate: self.format.nSamplesPerSec,
            channels: self.format.nChannels,
        };
        let out = UNCOMPRESSEDAUDIOFORMAT {
            guidFormatType: KSDATAFORMAT_SUBTYPE_IEEE_FLOAT,
            dwSamplesPerFrame: u32::from(info.channels),
            dwBytesPerSampleContainer: 4,
            dwValidBitsPerSample: 32,
            fFramesPerSecond: info.rate as f32,
            dwChannelMask: info.channel_mask(),
        };
        // SAFETY: 调用方传入非空输出指针。
        unsafe {
            puncompressedaudioformat.write(out);
        }
        Ok(())
    }
}

/// 校验请求格式与本 APO 约束；返回规范化的 `FormatInfo`。
pub fn validate_request(
    requested: Option<&IAudioMediaType>,
    opposite: Option<&IAudioMediaType>,
) -> Result<FormatInfo> {
    let reject = || windows::core::Error::from(APOERR_FORMAT_NOT_SUPPORTED);
    let requested = requested.ok_or_else(reject)?;
    let info = parse_media_type(requested).ok_or_else(reject)?;
    if let Some(opposite) = opposite {
        let other = parse_media_type(opposite).ok_or_else(reject)?;
        if other != info {
            return Err(reject());
        }
    }
    Ok(info)
}
