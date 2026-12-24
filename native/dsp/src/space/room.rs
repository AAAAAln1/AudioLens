//! 八路正交反馈延迟网。以实际取整后的传播帧数计算每路的能量衰减。
use super::Pair;

const LINES: usize = 8;

pub(super) struct Room {
    delay: [Vec<f32>; LINES],
    pos: [usize; LINES],
    taps: Vec<Pair>,
    early: [usize; 2],
    head: usize,
    age: usize,
    gain: [f32; LINES],
    target: [f32; LINES],
    remaining: usize,
}

impl Room {
    pub fn new(rate: usize) -> Self {
        // wasm32 的 usize 无法容纳 96 kHz × 125000 微秒的中间乘积。
        let frames = |us: u64| ((rate as u64 * us + 500_000) / 1_000_000) as usize;
        Self {
            delay: [4177, 5281, 6469, 7489, 8779, 9973, 11503, 13127]
                .map(|us| vec![0.0; frames(us)]),
            pos: [0; LINES],
            taps: vec![[0.0; 2]; frames(125000)],
            early: [frames(25000), frames(55000)],
            head: 0,
            age: 0,
            gain: [0.0; LINES],
            target: [0.0; LINES],
            remaining: 0,
        }
    }

    pub fn decay(&mut self, frames: f32, smooth: usize) {
        // 振幅在一个 RT60 内降至千分之一。矩阵归一化后不改变反馈总能量。
        self.target = self
            .delay
            .each_ref()
            .map(|d| 0.001_f32.powf(d.len() as f32 / frames));
        self.remaining = smooth;
        if smooth == 0 {
            self.gain = self.target;
            // 逻辑清空，避免在块边界擦写整片延迟内存。
            self.age = 0;
        }
    }

    pub fn tick(&mut self, x: Pair, stage: bool) -> Pair {
        let mut v = [0.0; LINES];
        for (i, sample) in v.iter_mut().enumerate() {
            if self.remaining > 0 {
                self.gain[i] += (self.target[i] - self.gain[i]) / self.remaining as f32;
            }
            if self.age >= self.delay[i].len() {
                *sample = self.delay[i][self.pos[i]] * self.gain[i];
            }
        }
        self.remaining = self.remaining.saturating_sub(1);
        let mut wet = [
            (v[0] - v[2] + v[5] + v[7]) * 0.5,
            (v[1] + v[3] + v[4] - v[6]) * 0.5,
        ];
        // 三层蝶形混合，让每次回授扩散到全部路径。
        for step in [1, 2, 4] {
            for block in v.chunks_exact_mut(2 * step) {
                for i in 0..step {
                    let (a, b) = (block[i], block[i + step]);
                    block[i] = a + b;
                    block[i + step] = a - b;
                }
            }
        }
        for (i, line) in self.delay.iter_mut().enumerate() {
            let value = 0.353_553_38 * v[i] + x[i % 2] * 0.5;
            line[self.pos[i]] = if value.abs() < 1e-30 { 0.0 } else { value };
            self.pos[i] += 1;
            if self.pos[i] == line.len() {
                self.pos[i] = 0;
            }
        }
        if stage {
            let n = self.taps.len();
            let read = |frames| {
                if self.age >= frames {
                    self.taps[(self.head + n - frames) % n]
                } else {
                    [0.0; 2]
                }
            };
            let a = read(self.early[0]);
            let b = read(self.early[1]);
            let echo = read(n);
            for c in 0..2 {
                // 近墙同侧，远墙交叉，另加 125 ms 单次回声。
                wet[c] = 0.45 * wet[c] + 0.55 * a[c] + 0.36 * b[1 - c] + 0.23 * echo[c];
            }
            self.taps[self.head] = x;
            self.head = (self.head + 1) % n;
        }
        self.age = self.age.saturating_add(1);
        wet
    }
}
