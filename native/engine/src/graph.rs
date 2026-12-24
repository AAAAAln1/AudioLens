//! 输入与输出可使用独立的设备时钟。所有队列和插值表均在 Start 前分配。
use crate::mixer::{Bus, Input, Mixer, Scene};
mod record;
use crate::record_queue::TapWriter;
use crate::{console, lifecycle::Control, Fault, Result};
use audiolens_live::{Kernel, CAP};
use serde::Serialize;
use std::f64::consts::PI;

const TAPS: usize = 32;
const LEFT: usize = TAPS / 2 - 1;
const PHASES: usize = 512;
const MAX_PPM: f64 = 500.;

type Stereo = [f32; 2];

#[derive(Debug, Default, Clone, Copy, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Counters {
    pub underflows: u64,
    pub overflows: u64,
    pub input_frames: u64,
    pub startup_frames: u64,
    pub invalid_samples: u64,
    pub ppm: f64,
    pub capacity_frames: usize,
    pub max_depth: usize,
}

fn coefficients(ratio: f64) -> Vec<[f32; TAPS]> {
    let cutoff = (1. / ratio).min(1.);
    (0..PHASES)
        .map(|phase| {
            let mut row = [0.; TAPS];
            for (i, coef) in row.iter_mut().enumerate() {
                let x = i as f64 - LEFT as f64 - phase as f64 / PHASES as f64;
                let sinc = if x == 0. {
                    cutoff
                } else {
                    (PI * x * cutoff).sin() / (PI * x)
                };
                let t = 2. * PI * x / TAPS as f64;
                *coef = (sinc * (0.42 + 0.5 * t.cos() + 0.08 * (2. * t).cos())) as f32;
            }
            let sum = row.iter().sum::<f32>();
            for k in &mut row {
                *k /= sum;
            }
            row
        })
        .collect()
}

struct ClockBridge {
    buffer: Vec<Stereo>,
    table: Vec<[f32; TAPS]>,
    cursor: usize,
    depth: usize,
    fraction: f64,
    ratio: f64,
    input_rate: usize,
    output_rate: usize,
    target: usize,
    drift: f64,
    started: bool,
}

impl ClockBridge {
    fn new(rate: u32, output: u32, target: usize) -> Self {
        let ratio = rate as f64 / output as f64;
        Self {
            buffer: vec![[0.; 2]; (rate as usize / 10 + 2 * TAPS).next_power_of_two()],
            table: coefficients(ratio),
            cursor: 0,
            depth: 0,
            fraction: 0.,
            ratio,
            input_rate: rate as usize,
            output_rate: output as usize,
            target,
            drift: 0.,
            started: false,
        }
    }
    fn push(
        &mut self,
        pcm: Option<&[f32]>,
        channels: usize,
        frames: usize,
        info: &mut Counters,
    ) -> Result<()> {
        if frames == 0
            || !matches!(channels, 1 | 2)
            || pcm.is_some_and(|p| p.len() != frames.saturating_mul(channels))
        {
            return Err(Fault::InvalidParam);
        }
        if frames > self.buffer.len() - LEFT - self.depth {
            info.overflows += 1;
            return Err(Fault::Overload);
        }
        let mask = self.buffer.len() - 1;
        for i in 0..frames {
            let mut pair = match pcm {
                None => [0.; 2], // 仅在驱动明确标记 SILENT 时使用。
                Some(p) if channels == 1 => [p[i] * std::f32::consts::FRAC_1_SQRT_2; 2],
                Some(p) => [p[2 * i], p[2 * i + 1]],
            };
            for value in &mut pair {
                if !value.is_finite() || value.abs() > 1e10 {
                    *value = 0.;
                    info.invalid_samples += 1;
                }
            }
            self.buffer[(self.cursor + self.depth + i) & mask] = pair;
        }
        self.depth += frames;
        info.input_frames += frames as u64;
        info.max_depth = info.max_depth.max(self.depth);
        Ok(())
    }
    fn begin(&mut self, frames: usize, info: &mut Counters) -> Result<bool> {
        // 96 kHz → 44.1 kHz 的 441 帧恰需 960 帧，浮点 ceil 会错误得到 961。
        let demand = frames
            .checked_mul(self.input_rate)
            .ok_or(Fault::Overload)?
            .div_ceil(self.output_rate);
        let target = self.target + demand + TAPS / 2;
        if !self.started && self.depth < target {
            info.startup_frames += frames as u64;
            return Ok(false);
        }
        self.started = true;
        // 水位误差经过平滑和死区，避免把驱动批量交付的抖动直接转为音高变化。
        self.drift += 0.01 * ((self.depth as f64 - target as f64) - self.drift);
        info.ppm =
            (self.drift.signum() * (self.drift.abs() - 2.).max(0.) * 8.).clamp(-MAX_PPM, MAX_PPM);
        let need = (self.fraction + self.step(info.ppm) * frames as f64).ceil() as usize + TAPS / 2;
        if self.depth < need {
            info.underflows += 1;
            return Err(Fault::Overload);
        }
        Ok(true)
    }
    fn step(&self, ppm: f64) -> f64 {
        self.ratio * (1. + ppm * 1e-6)
    }
    fn next(&mut self, ppm: f64) -> Stereo {
        let mask = self.buffer.len() - 1;
        let phase = (self.fraction * PHASES as f64) as usize;
        let pair = if phase == 0 && self.ratio <= 1. {
            self.buffer[self.cursor]
        } else {
            let mut sum = [0.; 2];
            for (i, coef) in self.table[phase].iter().enumerate() {
                let pair = self.buffer[(self.cursor + i).wrapping_sub(LEFT) & mask];
                sum[0] += pair[0] * coef;
                sum[1] += pair[1] * coef;
            }
            sum
        };
        self.fraction += self.step(ppm);
        let advance = self.fraction as usize;
        self.cursor = (self.cursor + advance) & mask;
        self.depth -= advance;
        self.fraction -= advance as f64;
        pair
    }
}

#[derive(Default)]
struct Port {
    source: Option<ClockBridge>,
    counters: Counters,
}

impl Port {
    fn next(&mut self, active: bool) -> Stereo {
        match self.source.as_mut() {
            Some(s) if active => s.next(self.counters.ppm),
            _ => [0.; 2],
        }
    }
}

struct Mixed {
    mixer: Mixer,
    planes: [[Vec<f32>; 2]; 4],
    silence: bool,
    fixture: Option<crate::fixture::Source>,
    #[cfg(windows)]
    media: Option<crate::media::Reader>,
}

impl Mixed {
    fn silent(&self) -> bool {
        #[cfg(windows)]
        if self.media.as_ref().is_some_and(|m| !m.empty()) {
            return false;
        }
        self.silence
    }
}

enum Path {
    Single(Box<Kernel>),
    Mixed(Box<Mixed>),
}

pub struct Graph {
    path: Path,
    ports: [Port; 4],
    rate: u32,
    commands: Option<console::Receiver>,
    recording: Option<TapWriter>,
    system: bool,
}

impl Graph {
    pub fn new(output: u32, input: Option<(u32, u32)>) -> Result<Self> {
        Self::create(output, [input, None, None, None], false, false)
    }

    /// 每个输入独立报告时钟和水位。未接入的端口不接受写入。
    pub fn mixed(output: u32, inputs: [Option<(u32, u32)>; 4]) -> Result<Self> {
        Self::create(output, inputs, true, false)
    }

    /// 宿主静音模式让四个通道实际处理零块，不注册任何采集源。
    pub fn silence_mixer(output: u32) -> Result<Self> {
        Self::create(output, [None; 4], true, true)
    }

    fn create(
        output: u32,
        inputs: [Option<(u32, u32)>; 4],
        mixed: bool,
        silence: bool,
    ) -> Result<Self> {
        let valid = |rate| matches!(rate, 44100 | 48000 | 96000);
        if !valid(output)
            || inputs
                .iter()
                .flatten()
                .any(|&(r, p)| !valid(r) || p == 0 || p > r / 20)
        {
            return Err(Fault::Unsupported);
        }
        let ports = inputs.map(|input| {
            let source =
                input.map(|(rate, period)| ClockBridge::new(rate, output, period as usize));
            let capacity_frames = source.as_ref().map_or(0, |s| s.buffer.len() - LEFT);
            Port {
                source,
                counters: Counters {
                    capacity_frames,
                    ..Counters::default()
                },
            }
        });
        let path = if mixed {
            let scene = Scene {
                channels: std::array::from_fn(|_| Some(Default::default())),
                ..Default::default()
            };
            Path::Mixed(Box::new(Mixed {
                mixer: Mixer::new(&scene.prepare(output)?)?,
                planes: std::array::from_fn(|_| std::array::from_fn(|_| vec![0.; CAP])),
                silence,
                fixture: None,
                #[cfg(windows)]
                media: None,
            }))
        } else {
            Path::Single(Box::new(Kernel::new(output)))
        };
        Ok(Self {
            path,
            ports,
            rate: output,
            commands: None,
            recording: None,
            system: false,
        })
    }
    pub fn connect(&mut self, session: &str, epoch: u64) -> Result<console::Console> {
        if self.commands.is_some() || self.frame() != 0 {
            return Err(Fault::DeviceBusy);
        }
        let (client, rx) = console::pair(
            session,
            epoch,
            self.rate,
            matches!(self.path, Path::Mixed(_)),
        )?;
        self.commands = Some(rx);
        Ok(client)
    }
    fn enqueue(
        &mut self,
        index: usize,
        pcm: Option<&[f32]>,
        channels: usize,
        frames: usize,
    ) -> Result<()> {
        let port = self.ports.get_mut(index).ok_or(Fault::InvalidParam)?;
        port.source.as_mut().ok_or(Fault::PermissionDenied)?.push(
            pcm,
            channels,
            frames,
            &mut port.counters,
        )
    }
    pub fn frame(&self) -> u64 {
        match &self.path {
            Path::Single(k) => k.frame,
            Path::Mixed(m) => m.mixer.frame(),
        }
    }
    pub fn counters(&self) -> Counters {
        self.ports[0].counters
    }
    pub fn port_counters(&self) -> [Counters; 4] {
        std::array::from_fn(|i| self.ports[i].counters)
    }
    pub fn mixer(&self) -> Option<&Mixer> {
        match &self.path {
            Path::Mixed(m) => Some(&m.mixer),
            Path::Single(_) => None,
        }
    }
    pub fn depth(&self) -> usize {
        self.ports[0].source.as_ref().map_or(0, |s| s.depth)
    }
    pub fn output(&mut self, out: &mut [f32], channels: usize, control: &Control) -> Result<()> {
        self.render_pending(out, channels, control)?;
        self.submitted();
        Ok(())
    }
    pub(crate) fn submitted(&mut self) {
        #[cfg(windows)]
        if let Path::Mixed(m) = &mut self.path {
            if let Some(reader) = &mut m.media {
                reader.submitted();
            }
        }
        if let Some(tap) = &mut self.recording {
            tap.submitted();
        }
        if let Some(receiver) = &mut self.commands {
            receiver.submitted();
        }
    }
    pub(crate) fn render_pending(
        &mut self,
        out: &mut [f32],
        channels: usize,
        control: &Control,
    ) -> Result<()> {
        if !matches!(channels, 1 | 2) || out.is_empty() || out.len() % channels != 0 {
            return Err(Fault::InvalidParam);
        }
        let frames = out.len() / channels;
        out.fill(0.);
        let mut active = [false; 4];
        for (port, status) in self.ports.iter_mut().zip(&mut active) {
            if let Some(src) = &mut port.source {
                *status = src.begin(frames, &mut port.counters)?;
            }
        }
        if let Some(receiver) = &mut self.commands {
            if !control.stopped() {
                match &mut self.path {
                    Path::Single(k) => receiver.begin(k)?,
                    Path::Mixed(m) => receiver.begin_mix(&mut m.mixer)?,
                }
            }
        }
        #[cfg(windows)]
        if let Path::Mixed(m) = &mut self.path {
            if let Some(reader) = &mut m.media {
                reader.begin(m.mixer.frame(), control.muted());
            }
        }
        if self.recording.is_some() {
            let frame = self.frame();
            let depth = self.depth();
            let counters = self.counters();
            let patch = self
                .commands
                .as_ref()
                .is_some_and(console::Receiver::applying);
            if let Some(tap) = &mut self.recording {
                tap.begin(
                    frame,
                    control.muted(),
                    patch,
                    counters.input_frames,
                    depth,
                    counters.ppm,
                );
            }
        }
        for block in out.chunks_mut(CAP * channels) {
            let n = block.len() / channels;
            let [left, right] = match &mut self.path {
                Path::Single(k) => {
                    k.mute(control.muted());
                    for i in 0..n {
                        let x = self.ports[0].next(active[0]);
                        k.audio[0][i] = x[0];
                        k.audio[1][i] = x[1];
                    }
                    if !k.process(n) {
                        return Err(Fault::Internal);
                    }
                    [&k.audio[4][..n], &k.audio[5][..n]]
                }
                Path::Mixed(m) => {
                    for (ch, [l, r]) in m.planes.iter_mut().enumerate() {
                        if active[ch] {
                            for i in 0..n {
                                [l[i], r[i]] = self.ports[ch].next(true);
                            }
                        }
                    }
                    if let Some(source) = &mut m.fixture {
                        source.fill(&mut m.planes, n);
                    }
                    #[cfg(windows)]
                    if let Some(reader) = &mut m.media {
                        reader.fill(
                            &mut m.planes[0],
                            n,
                            m.mixer.frame(),
                            self.recording.as_mut(),
                        );
                    }
                    let input = std::array::from_fn(|ch| {
                        let [l, r] = &m.planes[ch];
                        if active[ch] || m.silence {
                            Input::Stereo(&l[..n], &r[..n])
                        } else {
                            Input::Missing
                        }
                    });
                    m.mixer.process(input, n, control)?;
                    if let Some(tap) = &mut self.recording {
                        #[cfg(windows)]
                        let input = if let Some(reader) = &m.media {
                            let [left, right] = reader.dry(n);
                            [Input::Stereo(left, right), input[1], input[2], input[3]]
                        } else {
                            input
                        };
                        tap.rendered(input, &m.mixer);
                    }
                    if let Some(source) = &mut m.fixture {
                        source.record(input, &m.mixer)?;
                    }
                    m.mixer.output(Bus::Program)
                }
            };
            for (i, frame) in block.chunks_exact_mut(channels).enumerate() {
                let l = left[i];
                let r = right[i];
                if channels == 1 {
                    frame[0] = (l + r) * 0.5;
                } else {
                    frame.copy_from_slice(&[l, r]);
                }
            }
        }
        if control.muted() || matches!(&self.path, Path::Mixed(m) if m.silent()) {
            out.fill(0.);
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests;
