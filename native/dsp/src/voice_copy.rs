//! 离线变声副本。按输入帧流式处理，不改变输入时长，尾音由调用者单独选择。
use super::{
    filter::Bank,
    pitch::Pitch,
    space::{Effect, Params, Space},
    Protection, CAP, DELAY,
};

pub struct VoiceCopy {
    pub audio: [[f32; CAP]; 2],
    pitch: Option<[Pitch; 2]>,
    delay: Vec<[f32; 2]>,
    cursor: usize,
    dry: [[f32; CAP]; 2],
    high: Bank,
    room: Space,
    amount: f32,
    limiter: Protection,
}

impl VoiceCopy {
    /// 参数顺序为半音、共振峰倍率、干湿百分比、衰减秒、调制频率、调制深度。
    pub fn new(rate: u32, preset: u32, controls: [f32; 6]) -> Option<Self> {
        let [semi, formant, wet, rt60_s, modulation_hz, depth] = controls;
        if !matches!(rate, 44100 | 48000 | 96000)
            || !(-12.0..=12.0).contains(&semi)
            || !(0.75..=1.35).contains(&formant)
            || !(0.0..=100.0).contains(&wet)
        {
            return None;
        }
        let effect = match preset {
            0 | 1 => Effect::Bypass,
            2 => Effect::Robot,
            3 => Effect::Phone,
            4 => Effect::Radio,
            5 => Effect::Tape,
            6 => Effect::Reverb,
            7 => Effect::Stage,
            _ => return None,
        };
        let mut high = Bank::new();
        if preset == 1 {
            // 明亮清透的中心增益为 8 kHz +3 dB，Q=0.8。
            let theta = std::f64::consts::TAU * 8000. / f64::from(rate);
            let a = 10_f64.powf(3. / 40.);
            let alpha = theta.sin() / 1.6;
            let b = -2. * theta.cos();
            let c = [1. + alpha * a, b, 1. - alpha * a, b, 1. - alpha / a]
                .map(|v| v / (1. + alpha / a));
            if !high.stage(0, c) || !high.commit(1, 0) {
                return None;
            }
        }
        let pitch = if semi == 0. && formant == 1. {
            None
        } else {
            let mut channels = [Pitch::new(rate)?, Pitch::new(rate)?];
            for p in &mut channels {
                if !p.configure(semi, formant) {
                    return None;
                }
            }
            Some(channels)
        };
        let latency = pitch.as_ref().map_or(0, |p| p[0].latency_frames());
        let room = Space::new(
            rate,
            Params {
                effect,
                wet_percent: 100.,
                rt60_s,
                modulation_hz,
                depth,
            },
        )
        .ok()?;
        Some(Self {
            audio: [[0.; CAP]; 2],
            pitch,
            delay: vec![[0.; 2]; latency],
            cursor: 0,
            dry: [[0.; CAP]; 2],
            high,
            room,
            amount: wet / 100.,
            limiter: Protection::new(rate as f32),
        })
    }

    pub fn latency(&self) -> usize {
        self.delay.len() + DELAY
    }
    pub fn tail(&self) -> usize {
        if self.amount == 0. {
            0
        } else {
            self.room.tail_frames() + self.delay.len()
        }
    }

    pub fn process(&mut self, n: usize) -> bool {
        if !(1..=CAP).contains(&n) {
            return false;
        }
        for i in 0..n {
            let input = [self.audio[0][i], self.audio[1][i]];
            if input.iter().any(|v| !v.is_finite() || v.abs() > 1e10) {
                return false;
            }
            let dry = if self.delay.is_empty() {
                input
            } else {
                let previous = std::mem::replace(&mut self.delay[self.cursor], input);
                self.cursor = (self.cursor + 1) % self.delay.len();
                previous
            };
            self.dry[0][i] = dry[0];
            self.dry[1][i] = dry[1];
        }
        if let Some(pitch) = &mut self.pitch {
            for (p, channel) in pitch.iter_mut().zip(&mut self.audio) {
                p.process(&mut channel[..n]);
            }
        }
        let [l, r] = &mut self.audio;
        if self.room.process(&mut l[..n], &mut r[..n]).is_err() {
            return false;
        }
        for i in 0..n {
            let wet = self.high.step([l[i], r[i]]);
            let x = std::array::from_fn(|ch| {
                self.dry[ch][i] * (1. - self.amount) + wet[ch] * self.amount
            });
            [l[i], r[i]] = self.limiter.step(x);
        }
        true
    }
}

// 一个 Worker 持有一个 WASM 实例和固定双声道缓冲。任务结束或取消时释放整个实例。
#[cfg(target_arch = "wasm32")]
mod wasm {
    use super::*;
    #[no_mangle]
    pub extern "C" fn fx_create(
        rate: u32,
        preset: u32,
        semi: f32,
        formant: f32,
        wet: f32,
        decay: f32,
        hz: f32,
        depth: f32,
    ) -> *mut VoiceCopy {
        VoiceCopy::new(rate, preset, [semi, formant, wet, decay, hz, depth])
            .map_or(std::ptr::null_mut(), |fx| Box::into_raw(Box::new(fx)))
    }
    #[no_mangle]
    pub extern "C" fn fx_plane(fx: &mut VoiceCopy, channel: usize) -> *mut f32 {
        fx.audio
            .get_mut(channel)
            .map_or(std::ptr::null_mut(), |v| v.as_mut_ptr())
    }
    #[no_mangle]
    pub extern "C" fn fx_render(fx: &mut VoiceCopy, n: usize) -> bool {
        fx.process(n)
    }
    #[no_mangle]
    pub extern "C" fn fx_latency(fx: &VoiceCopy) -> usize {
        fx.latency()
    }
    #[no_mangle]
    pub extern "C" fn fx_tail(fx: &VoiceCopy) -> usize {
        fx.tail()
    }
}
