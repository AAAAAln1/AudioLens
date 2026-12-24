use super::Pair;
use std::f64::consts::{PI, TAU};

#[derive(Clone, Copy, Default)]
pub(super) struct Band {
    b: f64,
    a1: f64,
    a2: f64,
    state: [[[f64; 2]; 2]; 2],
}

impl Band {
    pub fn new(rate: f64, low: f64, high: f64) -> Self {
        // 双线性变换前分别预畸变。两节串联，每节在边界处衰减 1.505 dB。
        let lo = (PI * low / rate).tan();
        let hi = (PI * high / rate).tan();
        let width = (hi - lo) / (2.0_f64.sqrt() - 1.0).sqrt();
        let center2 = hi * lo;
        let norm = 1.0 / (1.0 + width + center2);
        Self {
            b: width * norm,
            a1: 2.0 * (center2 - 1.0) * norm,
            a2: (1.0 - width + center2) * norm,
            ..Self::default()
        }
    }

    pub fn tick(&mut self, mut input: Pair) -> Pair {
        for (channel, sample) in self.state.iter_mut().zip(&mut input) {
            let mut x = f64::from(*sample);
            for s in channel {
                let y = self.b * x + s[0];
                s[0] = s[1] - self.a1 * y;
                s[1] = -self.b * x - self.a2 * y;
                if s[0].abs() + s[1].abs() < 1e-30 {
                    *s = [0.0; 2];
                }
                x = y;
            }
            *sample = x as f32;
        }
        input
    }
}

#[derive(Clone, Copy)]
pub(super) struct Color {
    phone: Band,
    radio: Band,
    mean_square: f32,
    detector: f32,
    low: Pair,
    alpha: f32,
    phase: f64,
    step: f64,
}

impl Color {
    pub fn new(rate: f64) -> Self {
        Self {
            phone: Band::new(rate, 300.0, 3400.0),
            radio: Band::new(rate, 450.0, 2900.0),
            mean_square: 0.0,
            detector: (1.0 - (-1.0 / (0.02 * rate)).exp()) as f32,
            low: [0.0; 2],
            alpha: (1.0 - (-TAU * 6500.0 / rate).exp()) as f32,
            phase: 0.0,
            step: TAU / rate,
        }
    }

    pub fn phone(&mut self, x: Pair) -> Pair {
        self.phone.tick(x)
    }

    pub fn radio(&mut self, x: Pair) -> Pair {
        // 联动 RMS，门限 0.1 FS，4:1 压缩后软饱和，末端带通抑制带外谐波。
        let power = (x[0] * x[0] + x[1] * x[1]) * 0.5;
        self.mean_square += self.detector * (power - self.mean_square);
        if self.mean_square < 1e-30 {
            self.mean_square = 0.0;
        }
        let gain = if self.mean_square > 0.01 {
            (0.01 / self.mean_square).powf(0.375)
        } else {
            1.0
        };
        self.radio.tick(x.map(|v| (v * gain * 1.25).tanh() * 0.8))
    }

    pub fn modulate(&mut self, mut x: Pair, hz: f32, depth: f32, tape: bool) -> Pair {
        let carrier = self.phase.cos() as f32;
        self.phase += self.step * f64::from(hz);
        if self.phase >= TAU {
            self.phase -= TAU;
        }
        if !tape {
            return x.map(|v| v * (1.0 - depth + depth * carrier));
        }
        // 磁带采用周期性电平起伏，三次软削波在正负一处斜率为零。
        for (s, low) in x.iter_mut().zip(&mut self.low) {
            let u = (*s * 1.5).clamp(-1.0, 1.0);
            let shaped = u * (1.0 - u * u / 3.0) * (1.0 + depth * carrier);
            *low += self.alpha * (shaped - *low);
            if low.abs() < 1e-30 {
                *low = 0.0;
            }
            *s = *low;
        }
        x
    }
}
