//! F14 单声道平面，左右声道各建一个实例。延迟和最大额外窗尾均为一窗。
//! 离线结束时送入 latency_frames() 个零并裁掉开头同样多的帧，保留输入时长。
//! 需要完整窗尾时再送入 tail_frames() 个零。创建和销毁放在音频线程外。
#[path = "pitch/fft.rs"]
mod fft;
#[path = "pitch/spectrum.rs"]
mod spectrum;

use fft::{Bin, Fft};
use spectrum::Spectrum;
use std::f32::consts::TAU;

pub struct Pitch {
    fft: Fft,
    spectrum: Spectrum,
    window: Vec<f32>,
    input: Vec<f32>,
    overlap: Vec<f32>,
    bins: Vec<Bin>,
    cursor: usize,
    filled: usize,
    active: bool,
    ramp: usize,
    smoothing: usize,
    current: [f32; 2],
    target: [f32; 2],
    invalid: u64,
}

impl Pitch {
    /// 仅接受图契约中的采样率。所有环和频谱工作区一次分配。
    pub fn new(rate: u32) -> Option<Self> {
        let n = match rate {
            44100 | 48000 => 2048,
            96000 => 4096,
            _ => return None,
        };
        Some(Self {
            fft: Fft::new(n),
            spectrum: Spectrum::new(n),
            window: (0..n)
                .map(|i| 0.5 - 0.5 * (TAU * i as f32 / n as f32).cos())
                .collect(),
            input: vec![0.; n],
            overlap: vec![0.; n],
            bins: vec![Bin::default(); n],
            cursor: 0,
            filled: 0,
            active: false,
            ramp: 0,
            smoothing: rate as usize / 100,
            current: [0., 1.],
            target: [0., 1.],
            invalid: 0,
        })
    }

    pub fn latency_frames(&self) -> usize {
        self.input.len()
    }

    pub fn tail_frames(&self) -> usize {
        self.input.len()
    }

    pub fn invalid_samples(&self) -> u64 {
        self.invalid
    }

    /// 块边界提交，非法事务不改变已有目标或斜坡。初值立即生效，运行中平滑 10 ms。
    pub fn configure(&mut self, semitones: f32, formant: f32) -> bool {
        if !(-12.0..=12.0).contains(&semitones) || !(0.75..=1.35).contains(&formant) {
            return false;
        }
        let next = [semitones, formant];
        if self.target != next {
            self.target = next;
            if self.filled == 0 {
                self.current = next;
            } else {
                self.ramp = self.smoothing;
            }
        }
        true
    }

    /// 清除旧源和计数，保留最近一次合法设置。
    pub fn reset(&mut self) {
        self.input.fill(0.);
        self.overlap.fill(0.);
        self.spectrum.clear();
        self.cursor = 0;
        self.filled = 0;
        self.active = false;
        self.ramp = 0;
        self.current = self.target;
        self.invalid = 0;
    }

    /// 任意块长，原位逐帧等长处理。禁止在此路径扩容、加锁或调用宿主。
    pub fn process(&mut self, samples: &mut [f32]) {
        let n = self.input.len();
        for sample in samples {
            if !sample.is_finite() || sample.abs() > 1e10 {
                self.invalid = self.invalid.saturating_add(1);
                *sample = 0.;
            }
            if self.ramp > 0 {
                for (v, t) in self.current.iter_mut().zip(self.target) {
                    *v += (t - *v) / self.ramp as f32;
                }
                self.ramp -= 1;
                if self.ramp == 0 {
                    self.current = self.target;
                }
            }
            let i = self.cursor;
            let dry = self.input[i];
            self.input[i] = *sample;
            // 环中仅积累效果与原声的差值，默认值与干声逐位对齐。
            *sample = if self.filled == n {
                dry + self.overlap[i]
            } else {
                0.
            };
            self.overlap[i] = 0.;
            self.filled = (self.filled + 1).min(n);
            self.cursor = (i + 1) & (n - 1);
            if self.cursor % (n / 8) == 0 {
                if self.current != [0., 1.] {
                    self.active = true;
                    self.render();
                } else if self.active {
                    self.active = false;
                    self.spectrum.clear();
                }
            }
        }
    }

    fn render(&mut self) {
        let n = self.input.len();
        for (i, bin) in self.bins.iter_mut().enumerate() {
            *bin = Bin(self.input[(self.cursor + i) & (n - 1)] * self.window[i], 0.);
        }
        self.fft.transform(&mut self.bins, false);
        let ratio = (self.current[0] / 12.).exp2();
        self.spectrum.remap(&mut self.bins, ratio, self.current[1]);
        self.fft.transform(&mut self.bins, true);
        // 8 倍重叠的周期 Hann 窗平方和为 3。读写时钟始终每跳前进 N/8 帧。
        for (i, bin) in self.bins.iter().enumerate() {
            let j = (self.cursor + i) & (n - 1);
            let w = self.window[i];
            self.overlap[j] += (bin.0 / n as f32 - self.input[j] * w) * (w / 3.);
        }
    }
}
