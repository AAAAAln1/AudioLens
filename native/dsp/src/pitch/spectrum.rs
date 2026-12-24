use super::fft::Bin;
use std::f32::consts::TAU;

#[derive(Clone, Copy, Default)]
struct Peak {
    bin: usize,
    frequency: f32,
    amplitude: f32,
}

pub(super) struct Spectrum {
    previous: Vec<Bin>,
    shifted: Vec<Bin>,
    peaks: Vec<Peak>,
    phase: Vec<f32>,
    next: Vec<f32>,
    power: Vec<f32>,
}

impl Spectrum {
    pub fn new(n: usize) -> Self {
        let size = n / 2 + 1;
        Self {
            previous: vec![Bin::default(); size],
            shifted: vec![Bin::default(); size],
            peaks: vec![Peak::default(); size],
            phase: vec![0.; size],
            next: vec![0.; size],
            power: vec![0.; size],
        }
    }

    pub fn clear(&mut self) {
        self.previous.fill(Bin::default());
        self.phase.fill(0.);
    }

    fn detect(&mut self, input: &[Bin]) -> usize {
        let mut max = 0.0_f32;
        let mut total = 0.;
        for (p, x) in self.power.iter_mut().zip(input) {
            *p = x.energy();
            total += *p;
            max = max.max(*p);
        }
        // 宽带瞬态或无声帧缺少可跟踪的谐波，保留其到达时间与原相位。
        if max * self.power.len() as f32 <= 12. * total {
            return 0;
        }
        let floor = (max * 1e-7).max(1e-26);
        let mut count = 0;
        for (i, band) in self.power.windows(3).enumerate() {
            let [a, b, c] = [band[0], band[1], band[2]];
            if b <= floor || b <= a || b < c {
                continue;
            }
            // Hann 主瓣三点插值，频率单位为 FFT 格，低能量旁瓣不参与包络拟合。
            let (l, m, r) = (a.sqrt(), b.sqrt(), c.sqrt());
            let d = 2. * (r - l) / (l + 2. * m + r);
            self.peaks[count] = Peak {
                bin: i + 1,
                frequency: (i + 1) as f32 + d,
                amplitude: m * (1. + 0.7 * d * d),
            };
            count += 1;
        }
        count
    }

    pub fn remap(&mut self, bins: &mut [Bin], ratio: f32, formant: f32) {
        let end = bins.len() / 2;
        let count = self.detect(bins);
        self.next.fill(0.);
        if count == 0 {
            self.clear();
            return;
        }
        self.shifted.fill(Bin::default());
        self.shifted[0] = bins[0];
        let peaks = &self.peaks[..count];
        let mut start = 1;
        let mut left = 0;
        for (i, p) in peaks.iter().enumerate() {
            let k = p.bin;
            let stop = peaks.get(i + 1).map_or(end, |q| (k + q.bin) / 2 + 1);
            // 同峰主瓣共享中心相位差。跨帧相位剔除整数格推进后给出瞬时频率。
            let prev = self.previous[k];
            let delta = bins[k].rotate(Bin(prev.0, -prev.1));
            let step = TAU / 8.;
            let residual = delta.1.atan2(delta.0) / step - (k % 8) as f32;
            let estimate = k as f32 + residual - 8. * (residual / 8.).round();
            let freq = if prev.energy() > 1e-26 && (estimate - p.frequency).abs() < 0.65 {
                estimate
            } else {
                p.frequency
            };
            let offset = freq * (ratio - 1.);
            let shift = offset.round() as isize;
            let angle = if ratio == 1. {
                0.
            } else {
                (self.phase[k] + step * offset) % TAU
            };
            self.next[start..stop].fill(angle);
            // 横移谐波后在目标频率 / 共振峰倍率处重取原包络。游标单向移动，总工作量有界。
            let x = p.frequency * ratio / formant;
            while left + 1 < count && peaks[left + 1].frequency < x {
                left += 1;
            }
            let a = peaks[left];
            let amp = if let Some(b) = peaks.get(left + 1) {
                let t = ((x - a.frequency) / (b.frequency - a.frequency)).clamp(0., 1.);
                a.amplitude + (b.amplitude - a.amplitude) * t
            } else {
                a.amplitude
            };
            let gain = (amp / p.amplitude).clamp(0.015625, 64.);
            // 以窗中心为相位参考，奇数格平移需要补偿半周。
            let gain = if shift & 1 == 0 { gain } else { -gain };
            let (s, c) = angle.sin_cos();
            let rotation = Bin(c * gain, s * gain);
            for (j, bin) in bins[start..stop].iter().enumerate() {
                let dst = (start + j) as isize + shift;
                if dst > 0 && dst < end as isize {
                    let y = &mut self.shifted[dst as usize];
                    let v = bin.rotate(rotation);
                    y.0 += v.0;
                    y.1 += v.1;
                }
            }
            start = stop;
        }
        self.previous.copy_from_slice(&bins[..=end]);
        std::mem::swap(&mut self.phase, &mut self.next);
        bins[..=end].copy_from_slice(&self.shifted);
        for i in 1..end {
            bins[2 * end - i] = Bin(bins[i].0, -bins[i].1);
        }
    }
}
