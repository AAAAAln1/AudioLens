//! Windows APO 实时小块处理内核：零延迟直通、单段峰值 EQ、安全限幅、静音与平滑过渡。
//!
//! 设计要点：
//! - 无增强直通：输入样本（有限值）与输出逐样本一致，不经过任何算术运算。
//! - 非有限输入（NaN/±Inf）替换为 0 并计数，非有限输出同样被隔离为 0。
//! - 峰值 EQ 复用 [`crate::filter::Bank`]：拓扑切换（直通↔EQ）默认 20 ms 交叉淡化，
//!   连续参数（EQ 增益）变化默认 10 ms 交叉淡化。
//! - 安全限幅为瞬时收紧、80 ms 释放的零延迟峰值限幅，输出绝对值不超过 [`CEILING`]。
//! - 静音立即输出 0；解除静音后 20 ms 淡入，避免爆音。
use crate::filter::Bank;
use crate::{Ramp, CEILING};

pub const MODE_PASSTHROUGH: u32 = 0;
pub const MODE_PEAK_EQ: u32 = 1;
pub const MODE_MUTE: u32 = 2;
pub const GAIN_MIN_DB: f32 = -12.0;
pub const GAIN_MAX_DB: f32 = 12.0;
/// 峰值 EQ 中心频率（Hz）。
pub const EQ_FREQ_HZ: f32 = 1000.0;
/// 峰值 EQ 品质因数。
pub const EQ_Q: f32 = 1.0;
/// 连续参数平滑时间（ms）。
pub const SMOOTH_PARAM_MS: f32 = 10.0;
/// 拓扑/预设切换平滑时间（ms）。
pub const SMOOTH_SWITCH_MS: f32 = 20.0;
const LIMITER_RELEASE_MS: f32 = 80.0;

/// RBJ 峰值均衡器系数 `[b0, b1, b2, a1, a2]`（已按 a0 归一化）。
pub fn peaking_coefficients(rate: f32, gain_db: f32, freq_hz: f32, q: f32) -> [f64; 5] {
    let a = 10f64.powf(f64::from(gain_db) / 40.0);
    let w0 = 2.0 * std::f64::consts::PI * f64::from(freq_hz) / f64::from(rate);
    let (sin, cos) = w0.sin_cos();
    let alpha = sin / (2.0 * f64::from(q));
    let a0 = 1.0 + alpha / a;
    let b0 = (1.0 + alpha * a) / a0;
    let b1 = (-2.0 * cos) / a0;
    let b2 = (1.0 - alpha * a) / a0;
    let a1 = (-2.0 * cos) / a0;
    let a2 = (1.0 - alpha / a) / a0;
    [b0, b1, b2, a1, a2]
}

#[inline]
fn ms_frames(rate: f32, ms: f32) -> u32 {
    ((rate * ms / 1000.0).round() as u32).max(1)
}

/// 零延迟安全限幅：瞬时收紧到不超过上限，之后按 80 ms 平滑释放。
struct Limiter {
    ceiling: f32,
    gain: f32,
    release: f32,
}

impl Limiter {
    fn new(rate: f32) -> Self {
        Self {
            ceiling: CEILING,
            gain: 1.0,
            release: 1.0 - (-1.0 / (rate * LIMITER_RELEASE_MS / 1000.0)).exp(),
        }
    }
    fn reset(&mut self) {
        self.gain = 1.0;
    }
    #[inline]
    fn step(&mut self, x: [f32; 2]) -> [f32; 2] {
        let peak = x[0].abs().max(x[1].abs());
        let required = if peak > self.ceiling {
            self.ceiling / peak
        } else {
            1.0
        };
        if required < self.gain {
            self.gain = required;
        } else {
            self.gain += (1.0 - self.gain) * self.release;
            if self.gain > 1.0 {
                self.gain = 1.0;
            }
        }
        let mut y = [x[0] * self.gain, x[1] * self.gain];
        for s in y.iter_mut() {
            if *s > self.ceiling {
                *s = self.ceiling;
            } else if *s < -self.ceiling {
                *s = -self.ceiling;
            }
        }
        y
    }
}

/// APO 实时内核。所有状态在创建时预分配，`step` 不做堆分配、不加锁、不做 IO。
pub struct ApoKernel {
    rate: f32,
    bank: Bank,
    limiter: Limiter,
    level: Ramp,
    fade: u32,
    eq_engaged: bool,
    muted: bool,
    mode: u32,
    gain_db: f32,
    frame: u64,
    invalid: u64,
}

impl ApoKernel {
    /// 创建直通状态的内核。`rate` 为协商后的采样率（44100/48000/96000）。
    pub fn new(rate: u32) -> Self {
        let rate = rate as f32;
        Self {
            rate,
            bank: Bank::new(),
            limiter: Limiter::new(rate),
            level: Ramp::new(1.0),
            fade: 0,
            eq_engaged: false,
            muted: false,
            mode: MODE_PASSTHROUGH,
            gain_db: 0.0,
            frame: 0,
            invalid: 0,
        }
    }

    /// 复位 DSP 状态并立即恢复当前目标模式（保留已处理帧计数与当前控制）。
    pub fn reset(&mut self) {
        self.bank = Bank::new();
        self.limiter.reset();
        self.level = Ramp::new(1.0);
        self.fade = 0;
        self.eq_engaged = false;
        self.muted = false;
        self.jump(self.mode, self.gain_db);
    }

    /// 无过渡地立即设定目标状态（用于锁定/复位时恢复既有控制）。
    pub fn jump(&mut self, mode: u32, gain_db: f32) -> bool {
        if mode > MODE_MUTE
            || !gain_db.is_finite()
            || !(GAIN_MIN_DB..=GAIN_MAX_DB).contains(&gain_db)
        {
            return false;
        }
        self.bank = Bank::new();
        self.limiter.reset();
        self.fade = 0;
        self.eq_engaged = false;
        self.muted = false;
        self.level = Ramp::new(1.0);
        self.mode = mode;
        self.gain_db = gain_db;
        match mode {
            MODE_MUTE => {
                self.muted = true;
                self.level = Ramp::new(0.0);
            }
            MODE_PEAK_EQ => {
                let coeffs = peaking_coefficients(self.rate, gain_db, EQ_FREQ_HZ, EQ_Q);
                self.bank.stage(0, coeffs);
                self.bank.commit(1, 0);
                self.eq_engaged = true;
            }
            _ => {}
        }
        true
    }

    /// 应用控制：`mode` 取 0/1/2，`gain_db` 为峰值 EQ 增益（[-12, 12] dB）。
    /// 返回 `false` 表示参数非法且未修改状态。
    pub fn apply(&mut self, mode: u32, gain_db: f32) -> bool {
        if mode > MODE_MUTE
            || !gain_db.is_finite()
            || !(GAIN_MIN_DB..=GAIN_MAX_DB).contains(&gain_db)
        {
            return false;
        }
        if mode == MODE_PEAK_EQ && !(EQ_FREQ_HZ > 0.0 && EQ_FREQ_HZ < self.rate * 0.45) {
            return false;
        }
        if self.mode == mode && (mode != MODE_PEAK_EQ || self.gain_db == gain_db) {
            return true;
        }
        let n_switch = ms_frames(self.rate, SMOOTH_SWITCH_MS);
        let n_param = ms_frames(self.rate, SMOOTH_PARAM_MS);
        if mode == MODE_MUTE {
            self.muted = true;
            self.level = Ramp::new(0.0);
            self.bank = Bank::new();
            self.limiter.reset();
            self.eq_engaged = false;
            self.fade = 0;
            self.mode = MODE_MUTE;
            self.gain_db = gain_db;
            return true;
        }
        let releasing_mute = self.mode == MODE_MUTE;
        if releasing_mute {
            // 解除静音：从 0 淡入，避免爆音。
            self.muted = false;
            self.level.set(1.0, n_switch);
        }
        match mode {
            MODE_PASSTHROUGH => {
                // 旁路/退回原声立即生效：清空滤波状态，下一帧逐样本复制（解除静音仅保留淡入）。
                self.bank = Bank::new();
                self.limiter.reset();
                self.eq_engaged = false;
                self.fade = 0;
                if !releasing_mute {
                    self.level = Ramp::new(1.0);
                }
            }
            MODE_PEAK_EQ => {
                let coeffs = peaking_coefficients(self.rate, gain_db, EQ_FREQ_HZ, EQ_Q);
                if !self.eq_engaged {
                    self.bank.stage(0, coeffs);
                    self.bank.commit(1, n_switch as usize);
                    self.eq_engaged = true;
                    self.fade = n_switch;
                } else if gain_db != self.gain_db {
                    self.bank.stage(0, coeffs);
                    self.bank.commit(1, n_param as usize);
                    self.fade = n_param;
                }
            }
            _ => return false,
        }
        self.mode = mode;
        self.gain_db = gain_db;
        true
    }

    /// 处理一帧立体声样本（单声道时右声道传 0 并只取左声道）。
    #[inline]
    pub fn step(&mut self, x: [f32; 2]) -> [f32; 2] {
        let mut dry = x;
        for s in dry.iter_mut() {
            if !s.is_finite() {
                *s = 0.0;
                self.invalid = self.invalid.wrapping_add(1);
            }
        }
        self.frame = self.frame.wrapping_add(1);
        if self.muted {
            return [0.0; 2];
        }
        let level = self.level.next();
        let shaping = self.mode == MODE_PEAK_EQ || self.eq_engaged || self.fade > 0;
        let mut y = if shaping {
            let mut z = self.bank.step(dry);
            for s in z.iter_mut() {
                if !s.is_finite() {
                    *s = 0.0;
                    self.invalid = self.invalid.wrapping_add(1);
                }
            }
            let z = self.limiter.step(z);
            if level == 1.0 {
                z
            } else {
                [z[0] * level, z[1] * level]
            }
        } else {
            // 直通路径：无增强且电平为 1 时逐样本精确复制；仅安全限幅触发时介入。
            let scaled = if level == 1.0 && self.level.left == 0 {
                dry
            } else {
                [dry[0] * level, dry[1] * level]
            };
            let peak = scaled[0].abs().max(scaled[1].abs());
            if peak > self.limiter.ceiling || self.limiter.gain < 1.0 {
                self.limiter.step(scaled)
            } else {
                scaled
            }
        };
        if self.fade > 0 {
            self.fade -= 1;
            if self.fade == 0 && self.mode == MODE_PASSTHROUGH {
                self.limiter.reset();
            }
        }
        for s in y.iter_mut() {
            if !s.is_finite() {
                *s = 0.0;
                self.invalid = self.invalid.wrapping_add(1);
            }
        }
        y
    }

    /// 交错缓冲小块处理（非实时场景/测试用）。`channels` 为 1 或 2。
    pub fn process_interleaved(
        &mut self,
        channels: usize,
        input: &[f32],
        output: &mut [f32],
    ) -> bool {
        if !(1..=2).contains(&channels)
            || input.len() != output.len()
            || input.len() % channels != 0
        {
            return false;
        }
        let frames = input.len() / channels;
        for i in 0..frames {
            let (l, r) = if channels == 1 {
                (input[i], 0.0)
            } else {
                (input[i * 2], input[i * 2 + 1])
            };
            let y = self.step([l, r]);
            output[i * channels] = y[0];
            if channels == 2 {
                output[i * 2 + 1] = y[1];
            }
        }
        true
    }

    pub fn mode(&self) -> u32 {
        self.mode
    }
    pub fn eq_engaged(&self) -> bool {
        self.eq_engaged
    }
    pub fn frames(&self) -> u64 {
        self.frame
    }
    pub fn invalid_samples(&self) -> u64 {
        self.invalid
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn sine(rate: f32, freq: f32, amp: f32, i: usize) -> f32 {
        amp * (2.0 * std::f32::consts::PI * freq * i as f32 / rate).sin()
    }

    fn rms(x: &[f32]) -> f64 {
        (x.iter().map(|v| f64::from(*v) * f64::from(*v)).sum::<f64>() / x.len() as f64).sqrt()
    }

    #[test]
    fn passthrough_is_bit_exact_and_sanitizes_non_finite() {
        let mut k = ApoKernel::new(48000);
        let mut input = vec![0.0f32; 480];
        for (i, v) in input.iter_mut().enumerate() {
            *v = (i as f32 - 240.0) / 1024.0;
        }
        input[3] = f32::NAN;
        input[7] = f32::INFINITY;
        input[9] = f32::NEG_INFINITY;
        let mut out = vec![0.0f32; input.len()];
        assert!(k.process_interleaved(1, &input, &mut out));
        for (i, (a, b)) in input.iter().zip(&out).enumerate() {
            let expect = if a.is_finite() { *a } else { 0.0 };
            assert_eq!(b.to_bits(), expect.to_bits(), "frame {i}");
        }
        assert_eq!(k.invalid_samples(), 3);
        assert_eq!(k.frames(), 480);
    }

    #[test]
    fn peak_eq_boosts_and_cuts_target_band() {
        for rate in [44100u32, 48000, 96000] {
            for (gain_db, ratio_min, ratio_max) in [(6.0f32, 1.7f32, 2.3f32), (-6.0, 0.35, 0.58)] {
                let mut k = ApoKernel::new(rate);
                assert!(k.jump(MODE_PEAK_EQ, gain_db));
                let n = rate as usize;
                let input: Vec<f32> = (0..n).map(|i| sine(rate as f32, 1000.0, 0.1, i)).collect();
                let mut output = vec![0.0f32; n];
                assert!(k.process_interleaved(1, &input, &mut output));
                let tail = &output[n / 2..];
                let ratio = rms(tail) / rms(&input[n / 2..]);
                assert!(
                    ratio > f64::from(ratio_min) && ratio < f64::from(ratio_max),
                    "rate {rate} gain {gain_db} ratio {ratio}"
                );
            }
        }
    }

    #[test]
    fn eq_does_not_change_far_band() {
        let rate = 48000u32;
        let mut k = ApoKernel::new(rate);
        assert!(k.jump(MODE_PEAK_EQ, 9.0));
        let n = rate as usize;
        let input: Vec<f32> = (0..n).map(|i| sine(rate as f32, 100.0, 0.1, i)).collect();
        let mut output = vec![0.0f32; n];
        assert!(k.process_interleaved(1, &input, &mut output));
        let ratio = rms(&output[n / 2..]) / rms(&input[n / 2..]);
        assert!((ratio - 1.0).abs() < 0.03, "100 Hz ratio {ratio}");
    }

    #[test]
    fn limiter_bounds_output_in_eq_mode() {
        let rate = 48000u32;
        let mut k = ApoKernel::new(rate);
        assert!(k.jump(MODE_PEAK_EQ, 12.0));
        let mut input = vec![0.0f32; 4096];
        let mut output = vec![0.0f32; 4096];
        for (i, sample) in input.iter_mut().enumerate() {
            *sample = 0.9 * (2.0 * std::f32::consts::PI * 1000.0 * i as f32 / rate as f32).sin();
        }
        assert!(k.process_interleaved(1, &input, &mut output));
        assert!(output
            .iter()
            .all(|v| v.is_finite() && v.abs() <= CEILING + 1e-6));
    }

    #[test]
    fn mute_zeroes_and_release_fades_in() {
        let rate = 48000u32;
        let mut k = ApoKernel::new(rate);
        assert!(k.jump(MODE_PASSTHROUGH, 0.0));
        assert!(k.apply(MODE_MUTE, 0.0));
        let input: Vec<f32> = (0..480)
            .map(|i| 0.5 * (2.0 * std::f32::consts::PI * 440.0 * i as f32 / rate as f32).cos())
            .collect();
        let mut output = vec![1.0f32; 480];
        assert!(k.process_interleaved(1, &input, &mut output));
        assert!(output.iter().all(|v| *v == 0.0));
        // 解除静音：20 ms 淡入（960 帧）后恢复逐样本直通。
        assert!(k.apply(MODE_PASSTHROUGH, 0.0));
        let mut out2 = vec![0.0f32; 480];
        assert!(k.process_interleaved(1, &input, &mut out2));
        assert!(out2[0].abs() < 0.05, "first frame should be near silence");
        let mut out3 = vec![0.0f32; 480];
        assert!(k.process_interleaved(1, &input, &mut out3));
        // 淡入末尾逐步逼近直通
        assert!(out3[479].is_finite());
        let mut out4 = vec![0.0f32; 480];
        assert!(k.process_interleaved(1, &input, &mut out4));
        for i in 0..480 {
            assert_eq!(out4[i].to_bits(), input[i].to_bits());
        }
    }

    #[test]
    fn gain_change_is_continuous() {
        let rate = 48000u32;
        let mut k = ApoKernel::new(rate);
        assert!(k.jump(MODE_PEAK_EQ, 0.0));
        let warm_frames = 960usize;
        let frames = 2400usize;
        let total = warm_frames + frames;
        let input: Vec<f32> = (0..total)
            .map(|i| sine(rate as f32, 1000.0, 0.2, i))
            .collect();
        // 先以 0 dB 连续相位稳定运行
        let mut warm = vec![0.0f32; warm_frames];
        assert!(k.process_interleaved(1, &input[..warm_frames], &mut warm));
        assert!(warm.iter().all(|v| v.is_finite()));
        let last_before = warm[warm.len() - 1];
        let expected_next = input[warm_frames];
        // 连续增益变化：+9 dB，10 ms 平滑
        assert!(k.apply(MODE_PEAK_EQ, 9.0));
        let mut output = vec![0.0f32; frames];
        let tail_input = &input[warm_frames..warm_frames + frames];
        assert!(k.process_interleaved(1, tail_input, &mut output));
        assert!(
            (output[0] - last_before).abs() < 0.05 && (output[0] - expected_next).abs() < 0.05,
            "first frame after gain change jumped: {last_before} -> {} (expected {expected_next})",
            output[0]
        );
        let max_step = output
            .windows(2)
            .map(|w| (w[1] - w[0]).abs())
            .fold(0.0f32, f32::max);
        // 平滑过渡不产生远大于信号本体的跳变
        assert!(max_step < 0.3, "max step {max_step}");
        let tail = &output[frames - 480..];
        let ratio = rms(tail) / rms(&tail_input[frames - 480..]);
        assert!(ratio > 2.2 && ratio < 3.4, "final +9 dB ratio {ratio}");
    }
}
