use super::Pair;
const MAX: usize = 48;
type Coeff = [f64; 5];
#[derive(Clone, Copy, Default)]
struct Section {
    c: Coeff,
    z: [[f64; 2]; 2],
}
impl Section {
    fn apply(&mut self, x: &mut [f64; 2]) {
        let [b0, b1, b2, a1, a2] = self.c;
        for (v, z) in x.iter_mut().zip(&mut self.z) {
            let y = b0 * *v + z[0];
            z[0] = b1 * *v - a1 * y + z[1];
            z[1] = b2 * *v - a2 * y;
            *v = y;
        }
    }
}
#[derive(Clone, Copy)]
struct Cascade {
    sections: [Section; MAX],
    n: usize,
}
impl Cascade {
    fn run(&mut self, x: Pair) -> Pair {
        let mut y = x.map(f64::from);
        for s in &mut self.sections[..self.n] {
            s.apply(&mut y);
        }
        y.map(|v| v as f32)
    }
}
pub struct Bank {
    current: Cascade,
    old: Cascade,
    next: Cascade,
    remaining: usize,
    length: usize,
}
impl Default for Bank {
    fn default() -> Self {
        Self::new()
    }
}
impl Bank {
    pub(crate) fn transfer(&mut self, io: &mut super::state::Transfer) {
        io.count(&mut self.length, 96000);
        io.count(&mut self.remaining, self.length);
        for bank in [&mut self.current, &mut self.old] {
            io.count(&mut bank.n, MAX);
            for section in &mut bank.sections[..bank.n] {
                for v in &mut section.c {
                    io.double(v);
                }
                let c = section.c;
                io.check(
                    c.iter().all(|v| v.abs() <= 16.) && c[4].abs() < 1. && c[3].abs() < 1. + c[4],
                );
                for v in section.z.iter_mut().flatten() {
                    io.double(v);
                }
            }
        }
    }
    pub fn new() -> Self {
        let blank = Cascade {
            sections: [Section::default(); MAX],
            n: 0,
        };
        Self {
            current: blank,
            old: blank,
            next: blank,
            remaining: 0,
            length: 0,
        }
    }
    pub fn stage(&mut self, i: usize, c: Coeff) -> bool {
        // 实系数二阶分母的稳定区域。非法更新不能污染正在运行的级联。
        if i >= MAX
            || c.iter().any(|x| !x.is_finite() || x.abs() > 16.)
            || c[4].abs() >= 1.
            || c[3].abs() >= 1. + c[4]
        {
            return false;
        }
        self.next.sections[i] = Section {
            c,
            ..Default::default()
        };
        true
    }
    pub fn commit(&mut self, n: usize, length: usize) -> bool {
        if n > MAX {
            return false;
        }
        self.next.n = n;
        if n == self.current.n
            && (0..n).all(|i| self.current.sections[i].c == self.next.sections[i].c)
        {
            return true;
        }
        self.old = self.current;
        self.current = self.next;
        self.remaining = length;
        self.length = length;
        true
    }
    pub fn step(&mut self, x: Pair) -> Pair {
        let y = self.current.run(x);
        if self.remaining == 0 {
            return y;
        }
        let z = self.old.run(x);
        let mix = self.remaining as f32 / self.length as f32;
        self.remaining -= 1;
        [y[0] + (z[0] - y[0]) * mix, y[1] + (z[1] - y[1]) * mix]
    }
}
