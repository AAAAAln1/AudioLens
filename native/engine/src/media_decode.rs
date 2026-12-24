//! 仅在非实时工作线程上创建、读取和销毁。单声道按等功率中心声像分配。
use crate::{Fault, Result};
use std::sync::atomic::{AtomicBool, Ordering};
use std::{marker::PhantomData, path::Path, rc::Rc};
use windows::core::{Result as WinResult, PCWSTR};
use windows::Win32::{Media::MediaFoundation::*, System::Com::*};

mod local;
#[cfg(test)]
mod tests;

const AUDIO: u32 = MF_SOURCE_READER_FIRST_AUDIO_STREAM.0 as u32;
const MAX_BYTES: usize = 4 * 1024 * 1024;

// 即使 COM 已初始化，S_FALSE 也要配对释放。禁止跨线程移动或析构。
struct Runtime(PhantomData<Rc<()>>);

impl Runtime {
    fn start() -> Result<Self> {
        unsafe {
            CoInitializeEx(None, COINIT_MULTITHREADED)
                .ok()
                .map_err(|_| Fault::Internal)?;
            if MFStartup(MF_VERSION, MFSTARTUP_NOSOCKET).is_err() {
                CoUninitialize();
                return Err(Fault::Unsupported);
            }
        }
        Ok(Self(PhantomData))
    }
}

impl Drop for Runtime {
    fn drop(&mut self) {
        unsafe {
            let _ = MFShutdown();
            CoUninitialize();
        }
    }
}

pub struct Decoder {
    // Rust 按声明顺序释放字段，先退源读取器，最后退出 MF 和 COM。
    stream: Stream,
    _file: local::Local,
    _runtime: Runtime,
    total: u64,
    delivered: u64,
    offset: usize,
    failed: bool,
}

impl Decoder {
    /// AAC 编码延迟、容器时长与重采样尾帧可能不一致，先逐块计数，再重开同一文件。
    pub fn open(path: &Path, rate: u32) -> Result<Self> {
        Self::open_cancellable(path, rate, &AtomicBool::new(false))
    }

    /// 取消返回 IncompleteSession。只在打开期间借用标记，不打断正在执行的同步 MF 调用。
    pub fn open_cancellable(path: &Path, rate: u32, stop: &AtomicBool) -> Result<Self> {
        if !matches!(rate, 44100 | 48000 | 96000) {
            return Err(Fault::InvalidParam);
        }
        check_stop(stop)?;
        let file = local::Local::open(path)?;
        check_stop(stop)?;
        let runtime = Runtime::start()?;
        let mut probe = Stream::open(&file, rate)?;
        let mut total = 0u64;
        while probe.next(Some(stop))? {
            total = total
                .checked_add(probe.frames.len() as u64)
                .ok_or(Fault::Overload)?;
        }
        drop(probe);
        check_stop(stop)?;
        if total == 0 {
            return Err(Fault::IncompleteSession);
        }
        let stream = Stream::open(&file, rate)?;
        check_stop(stop)?;
        Ok(Self {
            stream,
            _file: file,
            _runtime: runtime,
            total,
            delivered: 0,
            offset: 0,
            failed: false,
        })
    }

    /// 输出采样率下的总帧数，读取过程不改变该值。
    pub fn duration(&self) -> u64 {
        self.total
    }

    /// 复用已校验的文件和帧数。新读取器创建成功后才丢弃原有位置和剩余样本。
    pub fn rewind(&mut self) -> Result<()> {
        self.stream = Stream::open(&self._file, self.stream.rate)?;
        self.delivered = 0;
        self.offset = 0;
        self.failed = false;
        Ok(())
    }

    /// 允许短读。只改写返回帧数对应的前缀，空目标无效，零只表示真实 EOF。
    pub fn read(&mut self, dst: &mut [[f32; 2]]) -> Result<usize> {
        if dst.is_empty() {
            return Err(Fault::InvalidParam);
        }
        if self.failed {
            return Err(Fault::IncompleteSession);
        }
        if self.offset == self.stream.frames.len() {
            self.failed = true;
            let ready = self.stream.next(None)?;
            if (!ready && self.delivered != self.total)
                || self.stream.frames.len() as u64 > self.total - self.delivered
            {
                return Err(Fault::IncompleteSession);
            }
            self.offset = 0;
            self.failed = false;
        }
        let rest = &self.stream.frames[self.offset..];
        let n = dst.len().min(rest.len());
        dst[..n].copy_from_slice(&rest[..n]);
        self.offset += n;
        self.delivered += n as u64;
        Ok(n)
    }
}

fn check_stop(stop: &AtomicBool) -> Result<()> {
    if stop.load(Ordering::Acquire) {
        return Err(Fault::IncompleteSession);
    }
    Ok(())
}

struct Stream {
    reader: IMFSourceReader,
    channels: u32,
    rate: u32,
    eof: bool,
    frames: Vec<[f32; 2]>,
}

impl Stream {
    fn open(file: &local::Local, rate: u32) -> Result<Self> {
        let (reader, channels) = unsafe { configure(PCWSTR(file.name.as_ptr()), rate) }
            .map_err(|_| Fault::Unsupported)?;
        let stream = Self {
            reader,
            channels,
            rate,
            eof: false,
            frames: Vec::new(),
        };
        stream.check_format()?;
        Ok(stream)
    }

    fn check_format(&self) -> Result<()> {
        let valid = || -> WinResult<bool> {
            unsafe {
                let t = self.reader.GetCurrentMediaType(AUDIO)?;
                Ok(t.GetGUID(&MF_MT_SUBTYPE)? == MFAudioFormat_Float
                    && t.GetUINT32(&MF_MT_AUDIO_BITS_PER_SAMPLE)? == 32
                    && t.GetUINT32(&MF_MT_AUDIO_NUM_CHANNELS)? == self.channels
                    && t.GetUINT32(&MF_MT_AUDIO_SAMPLES_PER_SECOND)? == self.rate
                    && t.GetUINT32(&MF_MT_AUDIO_BLOCK_ALIGNMENT)? == self.channels * 4)
            }
        };
        if valid().unwrap_or(false) {
            Ok(())
        } else {
            Err(Fault::Unsupported)
        }
    }

    fn next(&mut self, stop: Option<&AtomicBool>) -> Result<bool> {
        self.frames.clear();
        // 流时钟事件可不带样本，限制连续空事件数，防止坏文件卡住工作线程。
        for _ in 0..1024 {
            if let Some(stop) = stop {
                check_stop(stop)?;
            }
            if self.eof {
                return Ok(false);
            }
            let mut flags = 0;
            let mut sample = None;
            unsafe {
                self.reader
                    .ReadSample(AUDIO, 0, None, Some(&mut flags), None, Some(&mut sample))
            }
            .map_err(|_| Fault::IncompleteSession)?;
            let has = |flag: MF_SOURCE_READER_FLAG| flags & flag.0 as u32 != 0;
            if has(MF_SOURCE_READERF_ERROR) {
                return Err(Fault::IncompleteSession);
            }
            if has(MF_SOURCE_READERF_CURRENTMEDIATYPECHANGED)
                || has(MF_SOURCE_READERF_NATIVEMEDIATYPECHANGED)
            {
                self.check_format()?;
            }
            // 最后一个样本可以与 EOF 同时到达，先交付它。
            self.eof = has(MF_SOURCE_READERF_ENDOFSTREAM);
            if let Some(sample) = sample {
                unsafe { self.unpack(&sample) }?;
                if !self.frames.is_empty() {
                    return Ok(true);
                }
            }
        }
        Err(Fault::IncompleteSession)
    }

    unsafe fn unpack(&mut self, sample: &IMFSample) -> Result<()> {
        let err = |_| Fault::IncompleteSession;
        let len = sample.GetTotalLength().map_err(err)? as usize;
        if len == 0 {
            return Ok(());
        }
        if len > MAX_BYTES {
            return Err(Fault::Overload);
        }
        let buf = sample.ConvertToContiguousBuffer().map_err(err)?;
        let mut data = std::ptr::null_mut();
        let (mut max, mut size) = (0, 0);
        buf.Lock(&mut data, Some(&mut max), Some(&mut size))
            .map_err(err)?;
        let result = if data.is_null() || size > max || size as usize != len {
            Err(Fault::IncompleteSession)
        } else {
            // 锁内只借用字节，不假定 f32 对齐，任何解析错误都要解锁。
            unpack_frames(
                std::slice::from_raw_parts(data, len),
                self.channels,
                &mut self.frames,
            )
        };
        buf.Unlock().map_err(err)?;
        result
    }
}

fn unpack_frames(bytes: &[u8], channels: u32, frames: &mut Vec<[f32; 2]>) -> Result<()> {
    let stride = channels as usize * 4;
    if bytes.len() % stride != 0 {
        return Err(Fault::IncompleteSession);
    }
    frames
        .try_reserve(bytes.len() / stride)
        .map_err(|_| Fault::Overload)?;
    for b in bytes.chunks_exact(stride) {
        let x = f32::from_le_bytes(b[..4].try_into().unwrap());
        let pair = if channels == 1 {
            [x * std::f32::consts::FRAC_1_SQRT_2; 2]
        } else {
            [x, f32::from_le_bytes(b[4..].try_into().unwrap())]
        };
        if !pair[0].is_finite() || !pair[1].is_finite() {
            return Err(Fault::IncompleteSession);
        }
        frames.push(pair);
    }
    Ok(())
}

unsafe fn configure(path: PCWSTR, rate: u32) -> WinResult<(IMFSourceReader, u32)> {
    let bytes = MFCreateFile(
        MF_ACCESSMODE_READ,
        MF_OPENMODE_FAIL_IF_NOT_EXIST,
        MF_FILEFLAGS_NONE,
        path,
    )?;
    let reader = MFCreateSourceReaderFromByteStream(&bytes, None)?;
    reader.SetStreamSelection(MF_SOURCE_READER_ALL_STREAMS.0 as u32, false)?;
    reader.SetStreamSelection(AUDIO, true)?;
    let native = reader.GetNativeMediaType(AUDIO, 0)?;
    let channels = native.GetUINT32(&MF_MT_AUDIO_NUM_CHANNELS)?;
    if !matches!(channels, 1 | 2) {
        return Err(MF_E_INVALIDMEDIATYPE.into());
    }
    let ty = MFCreateMediaType()?;
    ty.SetGUID(&MF_MT_MAJOR_TYPE, &MFMediaType_Audio)?;
    ty.SetGUID(&MF_MT_SUBTYPE, &MFAudioFormat_Float)?;
    ty.SetUINT32(&MF_MT_AUDIO_NUM_CHANNELS, channels)?;
    ty.SetUINT32(&MF_MT_AUDIO_SAMPLES_PER_SECOND, rate)?;
    ty.SetUINT32(&MF_MT_AUDIO_BITS_PER_SAMPLE, 32)?;
    ty.SetUINT32(&MF_MT_AUDIO_BLOCK_ALIGNMENT, channels * 4)?;
    ty.SetUINT32(&MF_MT_AUDIO_AVG_BYTES_PER_SECOND, rate * channels * 4)?;
    reader.SetCurrentMediaType(AUDIO, None, &ty)?;
    Ok((reader, channels))
}
