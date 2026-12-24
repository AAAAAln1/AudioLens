//! 立体声平面块。所有内存在创建时分配，回调只访问实例所有的固定缓冲。
pub mod apo;
mod filter;
pub mod pitch;
mod protection;
pub mod space;
pub mod state;
mod voice;
pub mod voice_copy;
use filter::Bank;
use protection::Protection;
pub use voice::Voice;

pub const CAP: usize = 2048;
const CEILING: f32 = 0.891_250_9;
const DELAY: usize = 32;
type Pair = [f32; 2];

#[derive(Clone, Copy)]
struct Ramp {
    from: f32,
    to: f32,
    left: u32,
}
impl Ramp {
    fn new(v: f32) -> Self {
        Self {
            from: v,
            to: v,
            left: 0,
        }
    }
    fn set(&mut self, v: f32, n: u32) {
        if self.to == v {
            return;
        }
        self.to = v;
        self.left = n;
        if n == 0 {
            self.from = v;
        }
    }
    #[inline]
    fn next(&mut self) -> f32 {
        if self.left > 0 {
            self.from += (self.to - self.from) / self.left as f32;
            self.left -= 1;
            if self.left == 0 {
                self.from = self.to;
            }
        }
        self.from
    }
}

pub struct Kernel {
    pub audio: [[f32; CAP]; 6],
    rate: f32,
    gain: Ramp,
    wet: Ramp,
    level: Ramp,
    width: Ramp,
    pan: Ramp,
    safety: Protection,
    record_safety: Protection,
    record_audio: [[f32; CAP]; 2],
    recording: bool,
    pub filters: Bank,
    pub voice: Voice,
    emergency: bool,
    pub invalid: u64,
    pub frame: u64,
    pub peaks: [f32; 6],
    pub power: [f64; 6],
}
impl Kernel {
    pub fn new(rate: u32) -> Self {
        let rate = rate as f32;
        Self {
            audio: [[0.; CAP]; 6],
            rate,
            gain: Ramp::new(1.),
            wet: Ramp::new(1.),
            level: Ramp::new(1.),
            width: Ramp::new(1.),
            pan: Ramp::new(0.),
            safety: Protection::new(rate),
            record_safety: Protection::new(rate),
            record_audio: [[0.; CAP]; 2],
            recording: false,
            filters: Bank::new(),
            voice: Voice::new(rate),
            emergency: false,
            invalid: 0,
            frame: 0,
            peaks: [0.; 6],
            power: [0.; 6],
        }
    }
    pub fn configure(&mut self, gain: f32, level: f32, width: f32, pan: f32, flags: u32) -> bool {
        if !(-24.0..=24.0).contains(&gain)
            || !(-96.0..=12.0).contains(&level)
            || !(0.0..=200.0).contains(&width)
            || !(-1.0..=1.0).contains(&pan)
            || flags > 3
        {
            return false;
        }
        let n = if self.frame == 0 {
            0
        } else {
            (self.rate * 0.01) as u32
        };
        self.gain.set(10f32.powf(gain / 20.), n);
        self.level.set(
            if flags & 1 == 1 {
                0.
            } else {
                10f32.powf(level / 20.)
            },
            n,
        );
        self.wet.set(if flags & 2 == 2 { 0. } else { 1. }, 2 * n);
        self.width.set(width / 100., n);
        self.pan.set(pan, n);
        true
    }
    pub fn mute(&mut self, on: bool) {
        if self.emergency != on {
            self.safety.clear();
            self.record_safety.clear();
        }
        self.emergency = on;
    }
    /// 录音前瞻从当前帧开始，播放侧一直使用原保护器。快照只包含录音侧的延迟环。
    pub fn start_recording(&mut self, state: &mut state::State) -> bool {
        self.record_safety.clear();
        std::mem::swap(&mut self.safety, &mut self.record_safety);
        self.recording = self.save_state(state);
        std::mem::swap(&mut self.safety, &mut self.record_safety);
        self.recording
    }
    pub fn stop_recording(&mut self) {
        self.recording = false;
        self.record_safety.clear();
    }
    pub fn record_audio(&self) -> &[[f32; CAP]; 2] {
        &self.record_audio
    }
    pub fn process(&mut self, frames: usize) -> bool {
        if frames == 0 || frames > CAP || self.frame.checked_add(frames as u64).is_none() {
            return false;
        }
        self.peaks = [0.; 6];
        self.power = [0.; 6];
        for i in 0..frames {
            let mut x = [self.audio[0][i], self.audio[1][i]];
            for (ch, sample) in x.iter_mut().enumerate() {
                if !sample.is_finite() || sample.abs() > 1e10 {
                    *sample = 0.;
                    self.audio[ch][i] = 0.;
                    self.invalid += 1;
                }
            }
            let gain = self.gain.next();
            let src = self.voice.clean([x[0] * gain, x[1] * gain]);
            let mut y = self.voice.compress(self.filters.step(src));
            let delta = (y[0] - y[1]) * 0.5 * (self.width.next() - 1.);
            y[0] += delta;
            y[1] -= delta;
            let w = self.wet.next();
            for ch in 0..2 {
                y[ch] = if w == 1. {
                    y[ch]
                } else {
                    x[ch] + w * (y[ch] - x[ch])
                };
                self.audio[2 + ch][i] = y[ch];
            }
            let level = self.level.next();
            let pan = self.pan.next();
            let send = [
                y[0] * level * (1. - pan.max(0.)),
                y[1] * level * (1. + pan.min(0.)),
            ];
            let out = if self.emergency {
                [0.; 2]
            } else {
                self.safety.step(send)
            };
            if self.recording {
                let tap = if self.emergency {
                    [0.; 2]
                } else {
                    self.record_safety.step(send)
                };
                self.record_audio[0][i] = tap[0];
                self.record_audio[1][i] = tap[1];
            }
            self.audio[4][i] = out[0];
            self.audio[5][i] = out[1];
            for ch in 0..6 {
                let s = self.audio[ch][i];
                self.peaks[ch] = self.peaks[ch].max(s.abs());
                self.power[ch] += f64::from(s) * f64::from(s);
            }
        }
        self.frame += frames as u64;
        true
    }
}

// 地址只在实例存活期间有效。前端在 Worklet 构造阶段取得各平面视图。
#[cfg(target_arch = "wasm32")]
mod wasm {
    use super::*;
    #[no_mangle]
    pub extern "C" fn create(rate: u32) -> *mut Kernel {
        Box::into_raw(Box::new(Kernel::new(rate)))
    }
    #[no_mangle]
    pub extern "C" fn plane(k: &mut Kernel, i: usize) -> *mut f32 {
        k.audio[i].as_mut_ptr()
    }
    #[no_mangle]
    pub extern "C" fn record_plane(k: &mut Kernel, i: usize) -> *mut f32 {
        k.record_audio[i].as_mut_ptr()
    }
    #[no_mangle]
    pub extern "C" fn record_start(k: &mut Kernel, data: &mut state::State) -> bool {
        k.start_recording(data)
    }
    #[no_mangle]
    pub extern "C" fn record_stop(k: &mut Kernel) {
        k.stop_recording();
    }
    #[no_mangle]
    pub extern "C" fn capacity() -> usize {
        CAP
    }
    #[no_mangle]
    pub extern "C" fn latency() -> usize {
        DELAY
    }
    #[no_mangle]
    pub extern "C" fn render(k: &mut Kernel, n: usize) -> bool {
        k.process(n)
    }
    #[no_mangle]
    pub extern "C" fn params(k: &mut Kernel, g: f32, l: f32, w: f32, p: f32, f: u32) -> bool {
        k.configure(g, l, w, p, f)
    }
    #[no_mangle]
    pub extern "C" fn mute(k: &mut Kernel, m: bool) {
        k.mute(m)
    }
    #[no_mangle]
    pub extern "C" fn dynamics(
        k: &mut Kernel,
        gate: f32,
        threshold: f32,
        ratio: f32,
        attack: f32,
        release: f32,
        noise: f32,
        ess: f32,
        makeup: f32,
    ) -> bool {
        k.voice
            .configure([gate, threshold, ratio, attack, release, noise, ess, makeup])
    }
    #[no_mangle]
    pub extern "C" fn fault_count(k: &Kernel) -> u64 {
        k.invalid
    }
    #[no_mangle]
    pub extern "C" fn filter(
        k: &mut Kernel,
        i: usize,
        b0: f64,
        b1: f64,
        b2: f64,
        a1: f64,
        a2: f64,
    ) -> bool {
        k.filters.stage(i, [b0, b1, b2, a1, a2])
    }
    #[no_mangle]
    pub extern "C" fn commit(k: &mut Kernel, n: usize) -> bool {
        k.filters.commit(
            n,
            if k.frame == 0 {
                0
            } else {
                (k.rate * 0.020) as usize
            },
        )
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn transparent_and_partition_invariant() {
        for rate in [44100, 48000, 96000] {
            let mut k = Kernel::new(rate);
            let mut start = 0;
            for n in [1, 127, 240, 17, 480, 513, 64, 256, 512, 1024] {
                for i in 0..n {
                    k.audio[0][i] = (i + start) as f32 / 8192.;
                    k.audio[1][i] = -k.audio[0][i];
                }
                assert!(k.process(n));
                for i in 0..n {
                    let expected = (i + start).saturating_sub(DELAY) as f32 / 8192.;
                    assert_eq!(k.audio[4][i], expected);
                    assert_eq!(k.audio[5][i], -expected);
                }
                start += n;
            }
            assert_eq!(k.frame, start as u64);
        }
    }
    #[test]
    fn invalid_controls_and_emergency() {
        let mut k = Kernel::new(48000);
        k.frame = 1 << 53;
        assert!(!k.configure(f32::NAN, 0., 100., 0., 0));
        assert!(!k.configure(25., 0., 100., 0., 0));
        k.audio[0].fill(1.5);
        k.audio[0][0] = f32::NAN;
        k.audio[1][1] = f32::INFINITY;
        assert!(!k.process(CAP + 1));
        assert!(k.process(CAP));
        assert_eq!(k.invalid, 2);
        assert!(k.peaks[4] <= CEILING + 1e-6);
        k.mute(true);
        k.process(513);
        assert_eq!(k.peaks[4], 0.);
        k.mute(false);
        k.audio[0].fill(0.);
        k.process(CAP);
        assert_eq!(k.peaks[4], 0.);
        assert_eq!(k.frame, (1 << 53) + 4609);
    }
}
