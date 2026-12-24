//! 控制侧已经计算好滤波器和时间常数。外层状态机用 Release/Acquire 交接整个槽。
use crate::mixer::Channel;
use std::sync::atomic::{AtomicU32, AtomicU64, AtomicUsize, Ordering::Relaxed};

pub(crate) struct ChannelSlot {
    count: AtomicUsize,
    filters: [[AtomicU64; 5]; 48],
    strip: [AtomicU32; 4],
    dynamics: [AtomicU32; 8],
    sends: [AtomicU32; 3],
    flags: AtomicU32,
    threshold: AtomicU32,
    envelope: [AtomicU64; 4],
    hold: AtomicU32,
}

impl Default for ChannelSlot {
    fn default() -> Self {
        Self {
            count: AtomicUsize::new(0),
            filters: std::array::from_fn(|_| Default::default()),
            strip: Default::default(),
            dynamics: Default::default(),
            sends: Default::default(),
            flags: AtomicU32::new(0),
            threshold: AtomicU32::new(0),
            envelope: Default::default(),
            hold: AtomicU32::new(0),
        }
    }
}

fn put<const N: usize>(dest: &[AtomicU32; N], values: [f32; N]) {
    for (a, value) in dest.iter().zip(values) {
        a.store(value.to_bits(), Relaxed);
    }
}

fn get<const N: usize>(values: &[AtomicU32; N]) -> [f32; N] {
    std::array::from_fn(|i| f32::from_bits(values[i].load(Relaxed)))
}

impl ChannelSlot {
    pub fn put(&self, c: &Channel) {
        self.count.store(c.count, Relaxed);
        for (row, section) in self.filters.iter().zip(&c.sections[..c.count]) {
            for (a, value) in row.iter().zip(section) {
                a.store(value.to_bits(), Relaxed);
            }
        }
        put(&self.strip, c.strip);
        put(&self.dynamics, c.dynamics);
        put(&self.sends, c.sends);
        let flags = [c.muted, c.bypass, c.solo, c.pre, c.side, c.duck, c.auto];
        self.flags.store(
            flags
                .iter()
                .enumerate()
                .fold(0, |bits, (i, flag)| bits | (u32::from(*flag) << i)),
            Relaxed,
        );
        self.threshold.store(c.threshold.to_bits(), Relaxed);
        self.hold.store(c.hold, Relaxed);
        for (a, value) in self
            .envelope
            .iter()
            .zip([c.floor, c.attack, c.release, c.target])
        {
            a.store(value.to_bits(), Relaxed);
        }
    }

    pub fn take(&self) -> Channel {
        let count = self.count.load(Relaxed);
        let mut sections = [[0.; 5]; 48];
        for (dest, row) in sections[..count].iter_mut().zip(&self.filters) {
            *dest = std::array::from_fn(|j| f64::from_bits(row[j].load(Relaxed)));
        }
        let flags = self.flags.load(Relaxed);
        let [floor, attack, release, target] =
            std::array::from_fn(|i| f64::from_bits(self.envelope[i].load(Relaxed)));
        Channel {
            sections,
            count,
            dynamics: get(&self.dynamics),
            strip: get(&self.strip),
            muted: flags & 1 != 0,
            bypass: flags & 2 != 0,
            solo: flags & 4 != 0,
            pre: flags & 8 != 0,
            side: flags & 16 != 0,
            duck: flags & 32 != 0,
            auto: flags & 64 != 0,
            sends: get(&self.sends),
            threshold: f32::from_bits(self.threshold.load(Relaxed)),
            hold: self.hold.load(Relaxed),
            floor,
            attack,
            release,
            target,
        }
    }
}
