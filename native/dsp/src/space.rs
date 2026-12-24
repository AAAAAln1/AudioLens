//! F14 平面立体声，原位处理。构造和销毁放在音频线程之外。
//! 无前视，直达延迟 0 帧。湿声的传播时间属于效果，不做干路补偿。
//! 单声道调用者可在上游复制到双声道。输出保护由宿主总线负责。
#[path = "space/color.rs"]
mod color;
#[path = "space/room.rs"]
mod room;
use color::Color;
use room::Room;
type Pair = [f32; 2];

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Effect {
    Bypass,
    Reverb,
    Stage,
    Robot,
    Phone,
    Radio,
    Tape,
}

#[derive(Clone, Copy, Debug, PartialEq)]
pub struct Params {
    pub effect: Effect,
    /// 线性湿声百分比，0 至 100。
    pub wet_percent: f32,
    /// 混响衰减，0.1 至 4 秒。舞台独立回声不参与反馈。
    pub rt60_s: f32,
    /// 机器人与磁带共用的调制速率和深度，分别为 0 至 200 Hz、0 至 1。
    pub modulation_hz: f32,
    pub depth: f32,
}

impl Params {
    pub fn preset(effect: Effect) -> Self {
        let tape = effect == Effect::Tape;
        Self {
            effect,
            wet_percent: match effect {
                Effect::Reverb => 20.0,
                Effect::Stage => 35.0,
                _ => 100.0,
            },
            rt60_s: 1.2,
            modulation_hz: if tape { 4.0 } else { 42.0 },
            depth: if tape { 0.12 } else { 1.0 },
        }
    }

    fn validate(self) -> Result<(), SpaceError> {
        if !(0.0..=100.0).contains(&self.wet_percent)
            || !(0.1..=4.0).contains(&self.rt60_s)
            || !(0.0..=200.0).contains(&self.modulation_hz)
            || !(0.0..=1.0).contains(&self.depth)
        {
            return Err(SpaceError::Parameter);
        }
        Ok(())
    }
}

impl Default for Params {
    fn default() -> Self {
        Self::preset(Effect::Bypass)
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum SpaceError {
    SampleRate,
    Parameter,
    ChannelLength,
    TransitionBusy,
}

#[derive(Default)]
struct Smooth {
    value: f32,
    target: f32,
    left: usize,
}
impl Smooth {
    fn set(&mut self, target: f32, n: usize) {
        if n == 0 {
            self.value = target;
        } else if self.target == target {
            return;
        }
        self.left = n;
        self.target = target;
    }
    fn tick(&mut self) -> f32 {
        if self.left > 0 {
            self.value += (self.target - self.value) / self.left as f32;
            self.left -= 1;
            if self.left == 0 {
                self.value = self.target;
            }
        }
        self.value
    }
}

fn blend(x: Pair, y: Pair, t: f32) -> Pair {
    if t == 0.0 {
        return x;
    }
    if t == 1.0 {
        return y;
    }
    [x[0] * (1.0 - t) + y[0] * t, x[1] * (1.0 - t) + y[1] * t]
}

struct Path {
    p: Params,
    wet: Smooth,
    hz: Smooth,
    depth: Smooth,
    room: Room,
    color: Color,
}
impl Path {
    fn new(rate: usize, color: Color) -> Self {
        Self {
            p: Params::default(),
            wet: Smooth::default(),
            hz: Smooth::default(),
            depth: Smooth::default(),
            room: Room::new(rate),
            color,
        }
    }

    fn configure(&mut self, p: Params, rate: usize, n: usize) {
        if n == 0 || self.p.rt60_s != p.rt60_s {
            self.room.decay(rate as f32 * p.rt60_s, n);
        }
        self.wet.set(p.wet_percent / 100.0, n);
        self.hz.set(p.modulation_hz, n);
        self.depth.set(p.depth, n);
        self.p = p;
    }

    fn tick(&mut self, dry: Pair) -> Pair {
        use Effect::*;
        let wet = match self.p.effect {
            Bypass => return dry,
            Reverb | Stage => self.room.tick(dry, self.p.effect == Stage),
            Phone => self.color.phone(dry),
            Radio => self.color.radio(dry),
            Robot | Tape => self.color.modulate(
                dry,
                self.hz.tick(),
                self.depth.tick(),
                self.p.effect == Tape,
            ),
        };
        blend(dry, wet, self.wet.tick())
    }
}

pub struct Space {
    rate: usize,
    paths: [Path; 2],
    initial: Color,
    active: usize,
    fade: usize,
    remaining: usize,
    invalid: u64,
}

impl Space {
    pub const LATENCY_FRAMES: usize = 0;

    pub fn new(rate: u32, p: Params) -> Result<Self, SpaceError> {
        if !matches!(rate, 44100 | 48000 | 96000) {
            return Err(SpaceError::SampleRate);
        }
        p.validate()?;
        let initial = Color::new(f64::from(rate));
        let rate = rate as usize;
        let mut paths = std::array::from_fn(|_| Path::new(rate, initial));
        paths[0].configure(p, rate, 0);
        Ok(Self {
            rate,
            paths,
            initial,
            active: 0,
            fade: 0,
            remaining: 0,
            invalid: 0,
        })
    }

    /// 同效果连续参数 10 ms。切换效果时双路并行 20 ms，期间拒绝再次换拓扑。
    pub fn set_params(&mut self, p: Params) -> Result<(), SpaceError> {
        p.validate()?;
        let path = &mut self.paths[self.active];
        if path.p.effect == p.effect {
            path.configure(p, self.rate, self.rate / 100);
        } else {
            if self.fade > 0 {
                return Err(SpaceError::TransitionBusy);
            }
            self.active ^= 1;
            self.fade = self.rate / 50;
            let next = &mut self.paths[self.active];
            next.color = self.initial;
            next.configure(p, self.rate, 0);
        }
        if self.remaining > 0 {
            self.remaining = self.tail_budget();
        }
        Ok(())
    }

    /// 清除尾音和相位，立即采用已接受的目标值。异常计数按实例累计。
    pub fn reset(&mut self) {
        self.remaining = 0;
        self.fade = 0;
        let path = &mut self.paths[self.active];
        path.color = self.initial;
        path.configure(path.p, self.rate, 0);
    }

    pub fn invalid_samples(&self) -> u64 {
        self.invalid
    }

    fn clean(&mut self, x: f32) -> f32 {
        if x.is_finite() {
            x
        } else {
            self.invalid = self.invalid.saturating_add(1);
            0.0
        }
    }

    fn frame(&mut self, dry: Pair) -> Pair {
        // 极大有限值仅限制效果路径的内部运算。直通和干端保留原始有限样本。
        let safe = dry.map(|v| v.clamp(-1e12, 1e12));
        let run = |path: &mut Path| {
            let y = path.tick(safe);
            if path.p.effect == Effect::Bypass || path.wet.value == 0.0 {
                dry
            } else {
                y
            }
        };
        let y = run(&mut self.paths[self.active]);
        if self.fade == 0 {
            return y;
        }
        self.fade -= 1;
        let old = run(&mut self.paths[self.active ^ 1]);
        blend(old, y, 1.0 - self.fade as f32 / (self.rate / 50) as f32)
    }

    fn tail_budget(&self) -> usize {
        let p = self.paths[self.active].p;
        let frames = match p.effect {
            Effect::Reverb | Effect::Stage => {
                (2.0 * p.rt60_s * self.rate as f32).ceil() as usize + self.rate / 100
            }
            Effect::Phone | Effect::Radio | Effect::Tape => self.rate / 10,
            _ => 0,
        };
        frames.max(self.fade)
    }

    /// 任意等长块，返回实际处理帧数。零长块不推进时钟。
    pub fn process(&mut self, left: &mut [f32], right: &mut [f32]) -> Result<usize, SpaceError> {
        if left.len() != right.len() {
            return Err(SpaceError::ChannelLength);
        }
        for (l, r) in left.iter_mut().zip(right) {
            let dry = [self.clean(*l), self.clean(*r)];
            [*l, *r] = self.frame(dry);
        }
        if !left.is_empty() {
            self.remaining = self.tail_budget();
        }
        Ok(left.len())
    }

    /// 停源后另外渲染的帧预算。混响约两倍 RT60，额外覆盖参数平滑。
    pub fn tail_frames(&self) -> usize {
        self.remaining
    }

    /// 输出零输入下的自然尾音，仅前返回值帧有效，其余清零。耗尽后可 reset 再开新源。
    pub fn drain(&mut self, left: &mut [f32], right: &mut [f32]) -> Result<usize, SpaceError> {
        if left.len() != right.len() {
            return Err(SpaceError::ChannelLength);
        }
        let n = self.remaining.min(left.len());
        for i in 0..n {
            [left[i], right[i]] = self.frame([0.0; 2]);
        }
        left[n..].fill(0.0);
        right[n..].fill(0.0);
        self.remaining -= n;
        Ok(n)
    }
}
