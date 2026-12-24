//! 原位基二 FFT。逆变换的 1/N 合并到合成窗。
use std::f32::consts::TAU;

#[derive(Clone, Copy, Default)]
pub(super) struct Bin(pub f32, pub f32);

impl Bin {
    pub fn rotate(self, w: Self) -> Self {
        Self(self.0 * w.0 - self.1 * w.1, self.0 * w.1 + self.1 * w.0)
    }

    pub fn energy(self) -> f32 {
        self.0 * self.0 + self.1 * self.1
    }
}

pub(super) struct Fft {
    swaps: Vec<(usize, usize)>,
    roots: Vec<Bin>,
}

impl Fft {
    pub fn new(n: usize) -> Self {
        Self {
            swaps: (0..n)
                .map(|i| (i, i.reverse_bits() >> (usize::BITS - n.ilog2())))
                .filter(|&(i, j)| i < j)
                .collect(),
            roots: (0..n / 2)
                .map(|i| {
                    let (s, c) = (TAU * i as f32 / n as f32).sin_cos();
                    Bin(c, -s)
                })
                .collect(),
        }
    }

    pub fn transform(&self, data: &mut [Bin], inverse: bool) {
        for &(i, j) in &self.swaps {
            data.swap(i, j);
        }
        let n = data.len();
        for stage in 1..=n.ilog2() {
            let width = 1 << stage;
            for group in data.chunks_exact_mut(width) {
                let (a, b) = group.split_at_mut(width / 2);
                for (i, (x, y)) in a.iter_mut().zip(b).enumerate() {
                    let mut w = self.roots[i * (n / width)];
                    if inverse {
                        w.1 = -w.1;
                    }
                    let t = y.rotate(w);
                    *y = Bin(x.0 - t.0, x.1 - t.1);
                    *x = Bin(x.0 + t.0, x.1 + t.1);
                }
            }
        }
    }
}
