use super::{Pair, Ramp, CEILING, DELAY};
use std::f64::consts::PI;

const PHASES: usize = 8;
const ATTACK: u32 = (DELAY / 2 - 2) as u32;

// 32 点 Blackman 窗 sinc。相位零直接读原始样本，其余七相只参与检测。
fn interpolation() -> [[f32; DELAY]; PHASES - 1] {
    std::array::from_fn(|phase| {
        let mut row = std::array::from_fn(|i| {
            let t = i as f64 - (DELAY / 2 - 1) as f64 - (phase + 1) as f64 / PHASES as f64;
            let a = 2. * PI * t / DELAY as f64;
            let window = 0.42 + 0.5 * a.cos() + 0.08 * (2. * a).cos();
            ((PI * t).sin() / (PI * t) * window) as f32
        });
        let dc = row.iter().sum::<f32>();
        for v in &mut row {
            *v /= dc;
        }
        row
    })
}

pub(super) struct Protection {
    ring: [Pair; DELAY * 2],
    pos: usize,
    gain: Ramp,
    hold: usize,
    release: f32,
    coefficients: [[f32; DELAY]; PHASES - 1],
    bound: f32,
    hot: usize,
    limits: [f32; DELAY],
}

impl Protection {
    pub(super) fn transfer(&mut self, io: &mut super::state::Transfer) {
        io.count(&mut self.pos, DELAY - 1);
        io.count(&mut self.hold, DELAY);
        io.count(&mut self.hot, DELAY);
        io.ramp(&mut self.gain);
        for v in &mut self.limits {
            io.single(v);
            io.check((0.0..=1.0).contains(v));
        }
        let (front, back) = self.ring.split_at_mut(DELAY);
        for v in front.iter_mut().flatten() {
            io.single(v);
        }
        back.copy_from_slice(front);
    }
    pub fn new(rate: f32) -> Self {
        let coefficients = interpolation();
        // 只有整窗最大值乘以各相位绝对系数和均小于上限时，才能省掉卷积。
        let norm = coefficients
            .iter()
            .map(|row| row.iter().map(|v| v.abs()).sum::<f32>())
            .fold(1., f32::max);
        Self {
            ring: [[0.; 2]; DELAY * 2],
            pos: 0,
            gain: Ramp::new(1.),
            hold: 0,
            release: 1. - (-1. / (rate * 0.08)).exp(),
            coefficients,
            bound: CEILING / (norm + 0.001),
            hot: 0,
            limits: [1.; DELAY],
        }
    }
    pub fn clear(&mut self) {
        self.ring.fill([0.; 2]);
        self.limits.fill(1.);
        self.hot = 0;
        self.hold = 0;
        self.gain = Ramp::new(1.);
    }
    #[inline]
    fn detect(&self) -> f32 {
        let window = &self.ring[self.pos..self.pos + DELAY];
        let [l, r] = window[DELAY / 2 - 1];
        let mut peak = l.abs().max(r.abs());
        for row in &self.coefficients {
            let (mut a, mut b) = (0., 0.);
            for (sample, weight) in window.iter().zip(row) {
                a += sample[0] * weight;
                b += sample[1] * weight;
            }
            peak = peak.max(a.abs()).max(b.abs());
        }
        peak
    }
    #[inline]
    pub fn step(&mut self, x: Pair) -> Pair {
        let delayed = self.ring[self.pos];
        self.ring[self.pos] = x;
        self.ring[self.pos + DELAY] = x;
        self.pos = (self.pos + 1) % DELAY;
        if x[0].abs().max(x[1].abs()) >= self.bound {
            self.hot = DELAY;
        }
        let peak = if self.hot > 0 {
            self.hot -= 1;
            self.detect()
        } else {
            0.
        };
        // 检出区间距输出仍有 16 帧。新峰只能提前收紧目标，不能延期旧峰的保护。
        let required = if peak > CEILING { CEILING / peak } else { 1. };
        self.limits[self.pos] = required;
        if required < 1. && required <= self.gain.to {
            let length = if self.gain.left == 0 {
                ATTACK
            } else {
                self.gain.left
            };
            self.gain.set(required, length);
            self.hold = DELAY;
        }
        if self.hold > 0 {
            self.hold -= 1;
        } else if self.gain.from < 1. {
            let next = self.gain.from + (1. - self.gain.from) * self.release;
            // 瞬态消退时，仍在延迟环内的持续强信号也必须得到保护。
            let ceiling = self.limits.iter().copied().fold(1., f32::min);
            self.gain.set(
                if next == self.gain.from {
                    ceiling
                } else {
                    next.min(ceiling)
                },
                0,
            );
        }
        let g = self.gain.next();
        [delayed[0] * g, delayed[1] * g]
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn attenuates_between_samples_and_clears_delay() {
        let mut p = Protection::new(48000.);
        for i in 0..4096 {
            let x = if i % 4 < 2 { 0.84 } else { -0.84 };
            let [left, right] = p.step([x, -0.5 * x]);
            if i > 128 {
                assert!(left.abs() * std::f32::consts::SQRT_2 <= CEILING + 0.001);
                assert_eq!(right, -0.5 * left);
            }
        }
        p.clear();
        for _ in 0..DELAY {
            assert_eq!(p.step([0.1, 0.2]), [0.; 2]);
        }
        assert_eq!(p.step([0.; 2]), [0.1, 0.2]);
    }
}
