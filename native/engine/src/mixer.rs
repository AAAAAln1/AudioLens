//! 四路同钟平面 PCM → 节目、监听、录制。创建与销毁留在非实时线程。
//! `Scene::prepare` 生成固定配置；块边界 `apply`，再按实际帧数 `process`。
//! 输入已在宿主完成重采样。单声道按 mix.ts 等幅复制，勿重复施加声像增益。
mod scene;
pub(crate) use scene::Channel;
pub use scene::{Params, Prepared, Profile, Scene};

use crate::{lifecycle::Control, Fault, Result};
use audiolens_live::{Kernel, CAP};

// 共享 Kernel 的保护前瞻为 32 帧，推子前发送也须补上这段延迟。
const LOOKAHEAD: usize = 32;
pub const LATENCY_FRAMES: usize = 2 * LOOKAHEAD;

#[derive(Clone, Copy)]
pub enum Input<'a> {
    Missing,
    Mono(&'a [f32]),
    Stereo(&'a [f32], &'a [f32]),
}

impl<'a> Input<'a> {
    fn planes(self) -> Option<[&'a [f32]; 2]> {
        match self {
            Self::Missing => None,
            Self::Mono(x) => Some([x, x]),
            Self::Stereo(l, r) => Some([l, r]),
        }
    }
}

#[derive(Clone, Copy, Debug)]
pub enum Bus {
    Program,
    Monitor,
    Record,
}

#[derive(Clone, Copy, Debug)]
pub enum Tap {
    Input,
    Processed,
    PostFader,
}

#[derive(Clone, Copy, Debug)]
pub struct Meter {
    pub peak: [f32; 2],
    pub rms: [f64; 2],
    /// 自内核创建以来被隔离的异常样本数（按声道计）。
    pub invalid: u64,
}

fn meter(k: &Kernel, offset: usize, n: usize) -> Meter {
    Meter {
        peak: [k.peaks[offset], k.peaks[offset + 1]],
        rms: std::array::from_fn(|ch| (k.power[offset + ch] / n as f64).sqrt()),
        invalid: k.invalid,
    }
}

struct Strip {
    dsp: Box<Kernel>,
    config: Option<Channel>,
    delay: [[f32; 2]; LOOKAHEAD],
    pos: usize,
    sends: [f64; 3],
    pre: f64,
    pre_level: f64,
    active: bool,
    hold: u32,
    duck: f64,
    average: f64,
    gain: f64,
}

impl Strip {
    fn new(rate: u32) -> Self {
        Self {
            dsp: Box::new(Kernel::new(rate)),
            config: None,
            delay: [[0.; 2]; LOOKAHEAD],
            pos: 0,
            sends: [0.; 3],
            pre: 0.,
            pre_level: 1.,
            active: false,
            hold: 0,
            duck: 1.,
            average: 0.,
            gain: 1.,
        }
    }

    fn configure(&mut self, config: Option<Channel>, rate: u32) -> Result<()> {
        if let Some(c) = config {
            let k = &mut self.dsp;
            let [gain, level, width, pan] = c.strip;
            let flags = u32::from(c.muted) | (u32::from(c.bypass) << 1);
            let fade = if k.frame == 0 { 0 } else { rate as usize / 50 };
            // Prepared 的字段不可由调用者构造；这里仍检查共享内核的返回值。
            for (i, section) in c.sections[..c.count].iter().enumerate() {
                if !k.filters.stage(i, *section) {
                    return Err(Fault::Internal);
                }
            }
            if !k.filters.commit(c.count, fade)
                || !k.voice.configure(c.dynamics)
                || !k.configure(gain, level, width, pan, flags)
            {
                return Err(Fault::Internal);
            }
        }
        self.config = config;
        Ok(())
    }

    fn process(&mut self, input: Input<'_>, side: &mut [f32], rate: u32) -> Result<bool> {
        let n = side.len();
        let k = &mut self.dsp;
        let (Some(c), Some(planes)) = (&self.config, input.planes()) else {
            if self.active {
                self.active = false;
                self.delay.fill([0.; 2]);
                self.hold = 0;
                self.duck = 1.;
                self.gain = 1.;
                self.average = 0.;
                k.mute(true);
                // 旧源断开后舍弃滤波记忆，防止下次接入时重放旧源尾音。
                // Bank 和 Voice 都是纯定长值，图帧号由总线单独维护。
                k.filters = Default::default();
                k.voice = audiolens_live::Voice::new(rate as f32);
                k.frame = 0;
                self.configure(self.config, rate)?;
            }
            return Ok(false);
        };
        k.mute(false);
        for (dst, src) in k.audio.iter_mut().zip(planes) {
            dst[..n].copy_from_slice(src);
        }
        if !k.process(n) {
            return Err(Fault::Internal);
        }
        if c.side && !c.muted {
            for (i, v) in side.iter_mut().enumerate() {
                *v = v.max(k.audio[2][i].abs()).max(k.audio[3][i].abs());
            }
        }
        Ok(c.solo)
    }

    fn send(
        &mut self,
        buses: &mut [Box<Kernel>; 3],
        side: &[f32],
        solo: bool,
        smooth: f64,
        speed: f64,
    ) {
        let Some(c) = &self.config else { return };
        let mut goals = c.sends.map(f64::from);
        if solo && !c.solo {
            // 独听从本块首帧切断监听；解除时仍从零平滑恢复。
            self.sends[1] = 0.;
            goals[1] = 0.;
        }
        let pre = f64::from(u8::from(c.pre));
        let level = f64::from(u8::from(!c.muted));
        // 首块直接命中目标，避免零发送与独听在启动时泄漏。
        if !self.active {
            self.sends = goals;
            self.pre = pre;
            self.pre_level = level;
            self.active = true;
        }
        let a = &self.dsp.audio;
        for (i, key) in side.iter().enumerate() {
            let y = [a[2][i], a[3][i]];
            let before = self.delay[self.pos];
            // 前级绕过推子但仍响应普通静音，与推子后一起淡入淡出。
            self.pre_level += (level - self.pre_level).clamp(-smooth, smooth);
            self.delay[self.pos] = y.map(|v| v * self.pre_level as f32);
            self.pos = (self.pos + 1) % LOOKAHEAD;
            self.pre += (pre - self.pre) * smooth;
            // 与 W 一致，按双声道均方功率估计，静音冻结，最多提升 6 dB。
            let [l, r] = y.map(f64::from);
            let power = (l * l + r * r) * 0.5;
            if power > 1e-10 {
                self.average += (power - self.average) * speed;
            }
            if !c.auto || c.bypass {
                self.gain += (1. - self.gain) * smooth;
            } else if power > 1e-10 && self.average > 1e-7 {
                self.gain += ((c.target / self.average.sqrt()).min(1.995262) - self.gain) * speed;
            }
            // 只读各路推子前检测值，不从任何总线回送。保持以帧计，跨块连续。
            if !c.duck {
                self.hold = 0;
            } else if *key > c.threshold {
                self.hold = c.hold + 1;
            }
            let target = if self.hold > 0 { c.floor } else { 1. };
            self.hold = self.hold.saturating_sub(1);
            self.duck += (target - self.duck)
                * if target < self.duck {
                    c.attack
                } else {
                    c.release
                };
            for (b, bus) in buses.iter_mut().enumerate() {
                self.sends[b] += (goals[b] - self.sends[b]) * smooth;
                let gain = (self.sends[b] * self.gain * self.duck) as f32;
                for ch in 0..2 {
                    let post = a[4 + ch][i];
                    let sample = if b == 0 {
                        post
                    } else {
                        post + (before[ch] - post) * self.pre as f32
                    };
                    bus.audio[ch][i] += gain * sample;
                }
            }
        }
    }
}

pub struct Mixer {
    strips: [Strip; 4],
    buses: [Box<Kernel>; 3],
    side: [f32; CAP],
    rate: u32,
    smooth: f64,
    speed: f64,
    frames: usize,
    emergency: bool,
}

impl Mixer {
    /// 七个独立的共享内核在启动时分配。
    pub fn new(plan: &Prepared) -> Result<Self> {
        let rate = plan.rate;
        let mut mixer = Self {
            strips: std::array::from_fn(|_| Strip::new(rate)),
            buses: std::array::from_fn(|_| Box::new(Kernel::new(rate))),
            side: [0.; CAP],
            rate,
            smooth: 1. - (-100. / f64::from(rate)).exp(),
            speed: 1. - (-2.5 / f64::from(rate)).exp(),
            frames: 0,
            emergency: false,
        };
        mixer.apply(plan)?;
        Ok(mixer)
    }

    pub fn apply(&mut self, plan: &Prepared) -> Result<()> {
        if plan.rate != self.rate {
            return Err(Fault::InvalidParam);
        }
        for (s, c) in self.strips.iter_mut().zip(&plan.channels) {
            s.configure(*c, self.rate)?;
        }
        for (bus, off) in self.buses.iter_mut().zip(plan.bus_mute) {
            if !bus.configure(0., 0., 100., 0., u32::from(off)) {
                return Err(Fault::Internal);
            }
        }
        Ok(())
    }

    pub(crate) fn apply_main(&mut self, channel: Channel) -> Result<()> {
        self.strips[0].configure(Some(channel), self.rate)
    }

    pub fn frame(&self) -> u64 {
        self.buses[0].frame
    }

    /// 与场景分离。本机明确解除后，宿主 Control 的停止或静音仍优先。
    pub fn emergency(&mut self, active: bool) {
        self.emergency = active;
        if active {
            self.silence();
        }
    }

    fn silence(&mut self) {
        for k in &mut self.buses {
            k.mute(true);
            for ch in 4..6 {
                k.audio[ch][..self.frames].fill(0.);
                k.peaks[ch] = 0.;
                k.power[ch] = 0.;
            }
        }
        for s in &mut self.strips {
            s.dsp.mute(true);
            s.delay.fill([0.; 2]);
        }
    }

    /// 输入长度必须精确匹配；失败后不暴露上个块。缺路与数字静音分开处理。
    pub fn process(&mut self, inputs: [Input<'_>; 4], n: usize, control: &Control) -> Result<()> {
        self.frames = 0;
        if !(1..=CAP).contains(&n)
            || inputs
                .iter()
                .any(|x| x.planes().is_some_and(|p| p.iter().any(|v| v.len() != n)))
        {
            return Err(Fault::InvalidParam);
        }
        self.frame().checked_add(n as u64).ok_or(Fault::Overload)?;
        let muted = self.emergency || control.muted();
        self.side[..n].fill(0.);
        for k in &mut self.buses {
            k.audio[0][..n].fill(0.);
            k.audio[1][..n].fill(0.);
        }
        let mut solo = false;
        for (s, input) in self.strips.iter_mut().zip(inputs) {
            solo |= s.process(input, &mut self.side[..n], self.rate)?;
        }
        for (s, input) in self.strips.iter_mut().zip(inputs) {
            if !matches!(input, Input::Missing) {
                s.send(
                    &mut self.buses,
                    &self.side[..n],
                    solo,
                    self.smooth,
                    self.speed,
                );
            }
        }
        for k in &mut self.buses {
            k.mute(muted);
            if !k.process(n) {
                return Err(Fault::Internal);
            }
        }
        self.frames = n;
        // 再读一次原子标志，覆盖块内到达的紧急命令并清空两级前瞻。
        if muted || control.muted() {
            self.silence();
        }
        Ok(())
    }

    pub fn output(&self, bus: Bus) -> [&[f32]; 2] {
        let k = &self.buses[bus as usize];
        [&k.audio[4][..self.frames], &k.audio[5][..self.frames]]
    }

    pub fn bus_meter(&self, bus: Bus) -> Option<Meter> {
        (self.frames > 0).then(|| meter(&self.buses[bus as usize], 4, self.frames))
    }

    fn source(&self, index: usize) -> Option<&Kernel> {
        let s = self.strips.get(index)?;
        (self.frames > 0 && s.active).then_some(&s.dsp)
    }

    /// 输入为内核已隔离非有限样本后的平面。原始录音必须直接取宿主输入。
    pub fn tap(&self, index: usize, tap: Tap) -> Option<[&[f32]; 2]> {
        let k = self.source(index)?;
        let ch = 2 * tap as usize;
        Some([&k.audio[ch][..self.frames], &k.audio[ch + 1][..self.frames]])
    }

    pub fn meter(&self, index: usize, tap: Tap) -> Option<Meter> {
        Some(meter(self.source(index)?, 2 * tap as usize, self.frames))
    }
}
