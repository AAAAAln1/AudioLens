//! 边界快照只含运行状态，不复制指针、输入平面或 Rust 结构体的内存布局。
use super::{Kernel, Ramp};

pub const WORDS: usize = 1280;
pub type State = [f64; WORDS];

pub(crate) struct Transfer<'a> {
    data: &'a mut State,
    read: bool,
    pos: usize,
    valid: bool,
}

impl Transfer<'_> {
    fn word(&mut self, current: f64) -> f64 {
        let v = &mut self.data[self.pos];
        self.pos += 1;
        if !self.read {
            *v = current;
        }
        if !v.is_finite() || v.abs() > 1e30 {
            self.valid = false;
            return current;
        }
        *v
    }
    pub fn single(&mut self, v: &mut f32) {
        *v = self.word(*v as f64) as f32;
    }
    pub fn double(&mut self, v: &mut f64) {
        *v = self.word(*v);
    }
    pub fn count(&mut self, v: &mut usize, max: usize) {
        let n = self.word(*v as f64);
        if n.fract() == 0. && n >= 0. && n <= max as f64 {
            *v = n as usize;
        } else {
            self.valid = false;
        }
    }
    pub fn flag(&mut self, v: &mut bool) {
        let mut n = *v as usize;
        self.count(&mut n, 1);
        *v = n == 1;
    }
    pub fn frames(&mut self, v: &mut u64) {
        let mut hi = (*v >> 32) as usize;
        let mut lo = *v as u32 as usize;
        self.count(&mut hi, u32::MAX as usize);
        self.count(&mut lo, u32::MAX as usize);
        *v = ((hi as u64) << 32) | lo as u64;
    }
    pub fn ramp(&mut self, v: &mut Ramp) {
        self.single(&mut v.from);
        self.single(&mut v.to);
        let mut n = v.left as usize;
        self.count(&mut n, 96000);
        v.left = n as u32;
    }
    pub fn check(&mut self, valid: bool) {
        self.valid &= valid;
    }
}

impl Kernel {
    fn transfer(&mut self, data: &mut State, read: bool) -> bool {
        let mut io = Transfer {
            data,
            read,
            pos: 0,
            valid: true,
        };
        let rate = io.word(self.rate as f64);
        if rate != self.rate as f64 {
            return false;
        }
        io.frames(&mut self.frame);
        io.flag(&mut self.emergency);
        for value in [
            &mut self.gain,
            &mut self.wet,
            &mut self.level,
            &mut self.width,
            &mut self.pan,
        ] {
            io.ramp(value);
        }
        self.filters.transfer(&mut io);
        self.voice.transfer(&mut io);
        self.safety.transfer(&mut io);
        io.valid
    }
    pub fn save_state(&mut self, data: &mut State) -> bool {
        data.fill(0.);
        self.transfer(data, false)
    }
    /// 仅在离线侧加载，验证失败时不替换当前内核。
    pub fn load_state(&mut self, data: &mut State) -> bool {
        let mut next = Self::new(self.rate as u32);
        if !next.transfer(data, true) {
            return false;
        }
        *self = next;
        true
    }
}

#[cfg(target_arch = "wasm32")]
mod wasm {
    use super::*;
    #[no_mangle]
    pub extern "C" fn state_buffer() -> *mut State {
        Box::into_raw(Box::new([0.; WORDS]))
    }
    #[no_mangle]
    pub extern "C" fn state_words() -> usize {
        WORDS
    }
    #[no_mangle]
    pub extern "C" fn snapshot(k: &mut Kernel, data: &mut State) -> bool {
        k.save_state(data)
    }
    #[no_mangle]
    pub extern "C" fn restore(k: &mut Kernel, data: &mut State) -> bool {
        k.load_state(data)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn resume_inside_transition() {
        let mut original = Kernel::new(48000);
        original.frame = (1 << 53) + 3;
        original.audio[0].fill(0.96);
        original.audio[1].fill(-0.28);
        original.configure(6., -2., 120., -0.4, 0);
        original
            .voice
            .configure([-55., -25., 3., 10., 180., 6., 6000., 1.]);
        for i in 0..48 {
            assert!(original.filters.stage(i, [0.91, 0., 0., -0.09, 0.]));
        }
        original.filters.commit(48, 960);
        original.process(131);
        let mut data = [0.; WORDS];
        assert!(original.save_state(&mut data));
        let mut next = Kernel::new(48000);
        assert!(next.load_state(&mut data));
        assert_eq!(next.frame, original.frame);
        for c in 0..2 {
            next.audio[c] = original.audio[c];
        }
        next.process(1024);
        original.process(1024);
        assert_eq!(next.audio, original.audio);
        let frame = next.frame;
        data[1] = f64::NAN;
        assert!(!next.load_state(&mut data));
        assert_eq!(next.frame, frame);
        assert!(!Kernel::new(44100).load_state(&mut data));
    }
}
