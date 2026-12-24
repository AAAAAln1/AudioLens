use super::{Pair, Ramp};

// 连续分带噪声估计采用不同的上升和下降时间常数。噪声门独立工作。
#[derive(Clone, Copy, Default)]
struct Band {
    low: Pair,
    energy: f32,
    floor: f32,
    gain: f32,
}

pub struct Voice {
    rate: f32,
    gate: f32,
    open: bool,
    gate_gain: f32,
    envelope: f32,
    threshold: f32,
    slope: f32,
    gain: f32,
    attack: f32,
    release: f32,
    noise: f32,
    ess: f32,
    ess_low: Pair,
    ess_env: f32,
    makeup: Ramp,
    bands: [Band; 8],
    alpha: [f32; 8],
    fast: f32,
    slow: f32,
    fall: f32,
    frames: u64,
}
impl Voice {
    pub(crate) fn transfer(&mut self, io: &mut super::state::Transfer) {
        io.flag(&mut self.open);
        io.frames(&mut self.frames);
        io.ramp(&mut self.makeup);
        for x in [
            &mut self.gate,
            &mut self.gate_gain,
            &mut self.envelope,
            &mut self.threshold,
            &mut self.slope,
            &mut self.gain,
            &mut self.attack,
            &mut self.release,
            &mut self.noise,
            &mut self.ess,
            &mut self.ess_env,
        ] {
            io.single(x);
        }
        io.check(self.threshold > 0. && self.attack > 0. && self.release > 0.);
        for v in &mut self.ess_low {
            io.single(v);
        }
        for b in &mut self.bands {
            for v in &mut b.low {
                io.single(v);
            }
            io.single(&mut b.gain);
            io.single(&mut b.energy);
            io.single(&mut b.floor);
        }
    }
    pub fn new(rate: f32) -> Self {
        let coef = |ms: f32| 1. - (-1000. / (rate * ms)).exp();
        Self {
            rate,
            gate: 0.,
            open: true,
            gate_gain: 1.,
            envelope: 0.,
            threshold: 1.,
            slope: 0.,
            gain: 1.,
            attack: coef(10.),
            release: coef(120.),
            noise: 1.,
            ess: 0.,
            ess_low: [0.; 2],
            ess_env: 0.,
            makeup: Ramp::new(1.),
            bands: [Band {
                gain: 1.,
                ..Default::default()
            }; 8],
            alpha: [100., 220., 450., 900., 1800., 3600., 7200., 0.]
                .map(|f| 1. - (-std::f32::consts::TAU * f / rate).exp()),
            fast: coef(8.),
            slow: coef(2000.),
            fall: coef(50.),
            frames: 0,
        }
    }
    pub fn configure(&mut self, v: [f32; 8]) -> bool {
        let [gate, t, r, a, b, noise, ess, makeup] = v;
        if !(gate == 0. || (-80.0..=-10.0).contains(&gate))
            || !(-60.0..=0.0).contains(&t)
            || !(1.0..=20.0).contains(&r)
            || !(1.0..=200.0).contains(&a)
            || !(20.0..=2000.0).contains(&b)
            || !(0.0..=18.0).contains(&noise)
            || !(ess == 0. || (4000.0..=10000.0).contains(&ess))
            || !(-12.0..=12.0).contains(&makeup)
        {
            return false;
        }
        let lin = |db: f32| 10f32.powf(db / 20.);
        self.gate = if gate == 0. { 0. } else { lin(gate) };
        self.threshold = lin(t);
        self.slope = 1. / r - 1.;
        self.attack = 1. - (-1000. / (a * self.rate)).exp();
        self.release = 1. - (-1000. / (b * self.rate)).exp();
        self.noise = lin(-noise);
        self.ess = 1. - (-std::f32::consts::TAU * ess / self.rate).exp();
        self.makeup.set(lin(makeup), (self.rate * 0.01) as u32);
        true
    }
    pub fn clean(&mut self, mut x: Pair) -> Pair {
        let peak = x[0].abs().max(x[1].abs());
        self.envelope = peak.max(self.envelope * (1. - self.fall));
        self.open = self.gate == 0. || self.envelope > self.gate * if self.open { 0.6 } else { 1. };
        let target = if self.open { 1. } else { 0. };
        self.gate_gain +=
            (target - self.gate_gain) * if self.open { self.attack } else { self.release };
        if self.noise < 1. {
            let mut sum = [0.; 2];
            for (i, b) in self.bands.iter_mut().enumerate() {
                let mut band = x;
                if i < 7 {
                    for (value, low) in x.iter_mut().zip(&mut b.low) {
                        *low += (*value - *low) * self.alpha[i];
                        *value -= *low;
                    }
                    band = b.low;
                }
                let power = (band[0] * band[0] + band[1] * band[1]) * 0.5;
                b.energy += (power - b.energy) * self.fast;
                b.floor += (b.energy - b.floor)
                    * if self.frames < (self.rate * 0.1) as u64 || b.energy < b.floor {
                        self.fall
                    } else {
                        self.slow
                    };
                let g = (1. - b.floor / (b.energy + 1e-15)).max(self.noise);
                b.gain += (g - b.gain) * self.fast;
                for ch in 0..2 {
                    sum[ch] += band[ch] * b.gain;
                }
            }
            x = sum;
            self.frames += 1;
        }
        if self.ess > 0. {
            let mut high = [0.; 2];
            for ch in 0..2 {
                self.ess_low[ch] += (x[ch] - self.ess_low[ch]) * self.ess;
                high[ch] = x[ch] - self.ess_low[ch];
            }
            let p = high[0].abs().max(high[1].abs());
            self.ess_env = p.max(self.ess_env * (1. - self.fall));
            let amount = (self.ess_env / (self.envelope + 1e-8) * 2. - 0.35).clamp(0., 0.8);
            for ch in 0..2 {
                x[ch] -= amount * high[ch];
            }
        }
        x.map(|v| v * self.gate_gain)
    }
    pub fn compress(&mut self, x: Pair) -> Pair {
        let peak = x[0].abs().max(x[1].abs());
        let desired = if peak > self.threshold && self.slope != 0. {
            (peak / self.threshold).powf(self.slope)
        } else {
            1.
        };
        self.gain += (desired - self.gain)
            * if desired < self.gain {
                self.attack
            } else {
                self.release
            };
        let gain = self.gain * self.makeup.next();
        x.map(|v| v * gain)
    }
}
