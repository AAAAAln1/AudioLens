//! 事件驱动的共享模式。取得驱动缓冲后，无论图是否接受该块，都在同一线程归还。
use crate::devices::{Current, Devices, Mix};
use crate::{graph::Graph, lifecycle::Control, Fault, Result};
use serde::Serialize;
use windows::core::w;
use windows::Win32::Foundation::{CloseHandle, HANDLE};
use windows::Win32::Media::Audio::*;
use windows::Win32::System::Performance::{QueryPerformanceCounter, QueryPerformanceFrequency};
use windows::Win32::System::Threading::*;

pub fn tick() -> Result<i64> {
    let mut t = 0;
    unsafe { QueryPerformanceCounter(&mut t)? };
    Ok(t)
}

pub fn frequency() -> Result<i64> {
    let mut f = 0;
    unsafe { QueryPerformanceFrequency(&mut f)? };
    if f <= 0 {
        return Err(Fault::Internal);
    }
    Ok(f)
}

pub struct Priority(HANDLE);
impl Priority {
    pub fn enter() -> Result<Self> {
        let mut task = 0;
        Ok(Self(unsafe {
            AvSetMmThreadCharacteristicsW(w!("Pro Audio"), &mut task)?
        }))
    }
}
impl Drop for Priority {
    fn drop(&mut self) {
        unsafe {
            let _ = AvRevertMmThreadCharacteristics(self.0);
        }
    }
}

struct Event(HANDLE);
impl Drop for Event {
    fn drop(&mut self) {
        unsafe {
            let _ = CloseHandle(self.0);
        }
    }
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Opened {
    pub endpoint_id: String,
    pub requested_frames: u32,
    pub current: Current,
    pub buffer_frames: u32,
    pub clock_hz: u64,
}

pub struct Stream {
    client: IAudioClient3,
    clock: IAudioClock,
    event: Event,
    running: bool,
    pub info: Opened,
}

impl Stream {
    fn open(devices: &Devices, flow: EDataFlow, id: &str, short: bool) -> Result<Self> {
        Self::open_shared(devices, flow, id, short, false)
    }

    fn open_shared(
        devices: &Devices,
        flow: EDataFlow,
        id: &str,
        short: bool,
        loopback: bool,
    ) -> Result<Self> {
        if loopback && (flow != eRender || short) {
            return Err(Fault::InvalidParam);
        }
        let client = devices.client(flow, id)?;
        let mix = Mix::of(&client)?;
        let format = mix.format();
        if !format.supported() {
            return Err(Fault::Unsupported);
        }
        let periods = mix.periods(&client)?;
        let requested_frames = if short {
            periods.minimum
        } else {
            // 普通模式沿用当前周期，不强制变更其他应用正在使用的周期。
            Mix::current(&client)
                .ok()
                .filter(|p| p.format == format)
                .map_or(periods.default, |p| p.frames)
        };
        if short && requested_frames > format.rate / 200 {
            return Err(Fault::Unsupported);
        }
        let event = Event(unsafe { CreateEventW(None, false, false, None)? });
        unsafe {
            if loopback {
                // 回环绑定播放端点的共享混音格式。普通麦克风采集和独占模式均不进入此分支。
                client.Initialize(
                    AUDCLNT_SHAREMODE_SHARED,
                    AUDCLNT_STREAMFLAGS_LOOPBACK | AUDCLNT_STREAMFLAGS_EVENTCALLBACK,
                    0,
                    0,
                    mix.ptr(),
                    None,
                )?;
            } else {
                client.InitializeSharedAudioStream(
                    AUDCLNT_STREAMFLAGS_EVENTCALLBACK,
                    requested_frames,
                    mix.ptr(),
                    None,
                )?;
            }
            client.SetEventHandle(event.0)?;
        }
        let buffer_frames = unsafe { client.GetBufferSize()? };
        let current = Mix::current(&client)?;
        if current.format != format
            || buffer_frames == 0
            || buffer_frames > format.rate
            || current.frames > buffer_frames
            || (short && current.frames > format.rate / 200)
        {
            return Err(Fault::Unsupported);
        }
        let clock: IAudioClock = unsafe { client.GetService()? };
        let clock_hz = unsafe { clock.GetFrequency()? };
        if clock_hz == 0 {
            return Err(Fault::Unsupported);
        }
        Ok(Self {
            client,
            clock,
            event,
            running: false,
            info: Opened {
                endpoint_id: id.to_owned(),
                requested_frames,
                current,
                buffer_frames,
                clock_hz,
            },
        })
    }
    pub fn event(&self) -> HANDLE {
        self.event.0
    }
    pub fn start(&mut self) -> Result<()> {
        if self.running {
            return Err(Fault::DeviceBusy);
        }
        unsafe { self.client.Start()? };
        self.running = true;
        Ok(())
    }
    pub fn stop(&mut self) -> Result<()> {
        if self.running {
            unsafe { self.client.Stop()? };
            self.running = false;
            unsafe { self.client.Reset()? };
        }
        Ok(())
    }
    fn channels(&self) -> usize {
        self.info.current.format.channels as usize
    }
    pub fn is_alive(&self) -> bool {
        unsafe { self.client.GetCurrentPadding().is_ok() }
    }
}
impl Drop for Stream {
    fn drop(&mut self) {
        let _ = self.stop();
    }
}

#[derive(Clone, Copy, Default, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Sample {
    pub enter: i64,
    pub submitted: i64,
    pub leave: i64,
    pub frames: u32,
    pub padding: u32,
    pub flags: u32,
    pub device_position: u64,
    pub device_time_100ns: u64,
    pub depth: usize,
    pub ppm: f64,
    #[serde(serialize_with = "as_decimal")]
    pub graph_frame: u64,
}

fn as_decimal<S: serde::Serializer>(
    v: &u64,
    serializer: S,
) -> std::result::Result<S::Ok, S::Error> {
    serializer.collect_str(v)
}

pub struct Output {
    render: IAudioRenderClient,
    pub stream: Stream,
}
impl Output {
    // 独立监听时维持源端点的时钟。仅提交 SILENT，绝不把采集副本送回该端点。
    pub fn keep_clock(&self) -> Result<()> {
        let padding = unsafe { self.stream.client.GetCurrentPadding()? };
        let frames = self
            .stream
            .info
            .buffer_frames
            .checked_sub(padding)
            .ok_or(Fault::DeviceLost)?;
        if frames != 0 {
            unsafe {
                self.render.GetBuffer(frames)?;
                self.render
                    .ReleaseBuffer(frames, AUDCLNT_BUFFERFLAGS_SILENT.0 as u32)?;
            }
        }
        Ok(())
    }
    pub fn open(devices: &Devices, id: &str, short: bool) -> Result<Self> {
        let stream = Stream::open(devices, eRender, id, short)?;
        let render: IAudioRenderClient = unsafe { stream.client.GetService()? };
        // 启动前填充数字零，此段不计入音频图或回调耗时。
        let n = stream.info.buffer_frames;
        unsafe {
            render.GetBuffer(n)?;
            render.ReleaseBuffer(n, AUDCLNT_BUFFERFLAGS_SILENT.0 as u32)?;
        }
        Ok(Self { render, stream })
    }
    pub fn is_alive(&self) -> bool {
        self.stream.is_alive()
    }
    pub fn submit(
        &self,
        graph: &mut Graph,
        control: &Control,
        silent: bool,
        enter: i64,
    ) -> Result<Option<Sample>> {
        let padding = unsafe { self.stream.client.GetCurrentPadding()? };
        let frames = self
            .stream
            .info
            .buffer_frames
            .checked_sub(padding)
            .ok_or(Fault::DeviceLost)?;
        if frames == 0 {
            return Ok(None);
        }
        let mut sample = Sample {
            enter,
            padding,
            frames,
            graph_frame: graph.frame(),
            ..Sample::default()
        };
        let channels = self.stream.channels();
        let len = frames as usize * channels;
        let buffer = unsafe { self.render.GetBuffer(frames)? }.cast::<f32>();
        let result = if buffer.is_null() || !buffer.is_aligned() {
            Err(Fault::Internal)
        } else {
            // 格式已核实为紧密排列的 float32；WASAPI 只在 ReleaseBuffer 前授予写权限。
            let out = unsafe {
                buffer.write_bytes(0, len);
                std::slice::from_raw_parts_mut(buffer, len)
            };
            graph.render_pending(out, channels, control)
        };
        if result.is_err() || silent || control.muted() {
            sample.flags = AUDCLNT_BUFFERFLAGS_SILENT.0 as u32;
        }
        unsafe { self.render.ReleaseBuffer(frames, sample.flags)? };
        sample.submitted = tick()?;
        result?;
        graph.submitted();
        unsafe {
            self.stream.clock.GetPosition(
                &mut sample.device_position,
                Some(&mut sample.device_time_100ns),
            )?
        };
        sample.depth = graph.depth();
        sample.ppm = graph.counters().ppm;
        sample.leave = tick()?;
        Ok(Some(sample))
    }
}

pub struct Input {
    capture: IAudioCaptureClient,
    pub stream: Stream,
}
impl Input {
    pub fn loopback(devices: &Devices, id: &str) -> Result<Self> {
        let stream = Stream::open_shared(devices, eRender, id, false, true)?;
        let capture = unsafe { stream.client.GetService()? };
        Ok(Self { capture, stream })
    }
    pub fn open(devices: &Devices, id: &str, short: bool) -> Result<Self> {
        let stream = Stream::open(devices, eCapture, id, short)?;
        let capture = unsafe { stream.client.GetService()? };
        Ok(Self { capture, stream })
    }
    pub fn packet(&self, graph: &mut Graph, enter: i64) -> Result<Option<Sample>> {
        self.packet_on(graph, enter, 0)
    }
    pub fn packet_on(&self, graph: &mut Graph, enter: i64, port: usize) -> Result<Option<Sample>> {
        if unsafe { self.capture.GetNextPacketSize()? } == 0 {
            return Ok(None);
        }
        let mut buffer = std::ptr::null_mut();
        let mut s = Sample {
            enter,
            graph_frame: graph.frame(),
            ..Sample::default()
        };
        unsafe {
            self.capture.GetBuffer(
                &mut buffer,
                &mut s.frames,
                &mut s.flags,
                Some(&mut s.device_position),
                Some(&mut s.device_time_100ns),
            )?;
        }
        if s.frames == 0 {
            return Ok(None);
        }
        let channels = self.stream.channels();
        let ptr = buffer.cast::<f32>();
        let clock = crate::record_queue::Clock {
            device_frame: s.device_position,
            time_100ns: s.device_time_100ns,
            flags: s.flags,
        };
        let mut push = |input: Option<&[f32]>| {
            if port == 0 {
                graph.packet(input, channels, s.frames as usize, clock)
            } else {
                graph.push_channel(port, input, channels, s.frames as usize)
            }
        };
        let result = if s.frames > self.stream.info.buffer_frames {
            Err(Fault::DeviceLost)
        } else if s.flags & AUDCLNT_BUFFERFLAGS_SILENT.0 as u32 != 0 {
            push(None)
        } else if ptr.is_null() || !ptr.is_aligned() {
            Err(Fault::Internal)
        } else {
            // 仅在已批准的录制区间内复制首取点至有界队列，控制进程不接触 PCM。
            let input = unsafe { std::slice::from_raw_parts(ptr, s.frames as usize * channels) };
            push(Some(input))
        };
        unsafe { self.capture.ReleaseBuffer(s.frames)? };
        s.submitted = tick()?;
        result?;
        s.depth = graph.depth();
        s.leave = tick()?;
        Ok(Some(s))
    }
}

#[cfg(test)]
mod negotiation;
