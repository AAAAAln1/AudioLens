use super::{
    Position, Shared, DONE, ENDED, FAULTED, LOAD, LOOP, PAUSE, PAUSED, PLAY, PLAYING, REJECTED,
    UNLOAD,
};
use crate::record_queue::TapWriter;
use audiolens_live::CAP;
use std::sync::{atomic::Ordering::*, Arc};

pub(crate) struct Reader {
    shared: Arc<Shared>,
    now: Position,
    boundary: Option<Option<Position>>,
    old: Option<Position>,
    fade: u32,
    length: u32,
    dry: [Vec<f32>; 2],
}

impl Reader {
    pub(super) fn new(shared: Arc<Shared>, rate: u32) -> Self {
        Self {
            shared,
            now: Position::default(),
            boundary: None,
            old: None,
            fade: 0,
            length: rate / 50,
            dry: std::array::from_fn(|_| vec![0.; CAP]),
        }
    }

    pub fn empty(&self) -> bool {
        self.now.empty()
    }

    pub fn begin(&mut self, at: u64, muted: bool) {
        let op = self.shared.request.load(Acquire);
        if !(LOAD..=UNLOAD).contains(&op) {
            return;
        }
        self.boundary = Some(None);
        if (muted && !matches!(op, PAUSE | UNLOAD))
            || self.shared.expected.load(Relaxed) != self.now.state
        {
            return;
        }
        let Some(mut target) = self.shared.next.read() else {
            return;
        };
        if target.version != self.now.version + 1 {
            return;
        }
        target.applied = at;
        if matches!(op, PAUSE | LOOP) || (op == PLAY && self.now.state == PAUSED) {
            // 提交时以音频线程的游标为准。请求发出到生效之间仍可能有多个成功的驱动块。
            target.position = self.now.position;
            target.cycle = self.now.cycle;
        }
        if op == LOAD && self.now.state == PLAYING {
            self.old = Some(self.now);
            self.fade = self.length;
        } else if op != LOOP {
            self.old = None;
        }
        self.now = target;
        self.boundary = Some(Some(target));
    }

    fn sample(shared: &Shared, p: &mut Position) -> [f32; 2] {
        if p.state != PLAYING {
            return [0.; 2];
        }
        let lane = &shared.lanes[p.lane];
        let Some(frame) = lane.next() else {
            p.state = FAULTED;
            p.failed_read = lane.failed.load(Acquire);
            if !p.failed_read {
                p.underruns += 1;
            }
            return [0.; 2];
        };
        p.position += 1;
        if p.position == p.duration {
            if p.looping {
                p.position = 0;
                p.cycle += 1;
            } else {
                p.state = ENDED;
            }
        }
        frame
    }

    pub fn fill(
        &mut self,
        planes: &mut [Vec<f32>; 2],
        n: usize,
        at: u64,
        tap: Option<&mut TapWriter>,
    ) {
        let start = self.now;
        for i in 0..n {
            let frame = Self::sample(&self.shared, &mut self.now);
            [self.dry[0][i], self.dry[1][i]] = frame;
            let mut mixed = frame;
            if let Some(old) = &mut self.old {
                let before = Self::sample(&self.shared, old);
                self.fade -= 1;
                let a = self.fade as f32 / self.length as f32;
                mixed = std::array::from_fn(|c| before[c] * a + frame[c] * (1. - a));
                if self.fade == 0 {
                    self.old = None;
                }
            }
            [planes[0][i], planes[1][i]] = mixed;
        }
        if let Some(tap) = tap {
            if start.state != FAULTED && self.now.state == FAULTED {
                tap.media_gap(
                    n as u64
                        - (self.now.position + (self.now.cycle - start.cycle) * start.duration
                            - start.position),
                );
            } else if !start.empty() {
                tap.media_clock(
                    at,
                    start.version,
                    start.position,
                    start.state,
                    start.cycle,
                    start.looping,
                );
            }
        }
    }

    pub fn dry(&self, n: usize) -> [&[f32]; 2] {
        [&self.dry[0][..n], &self.dry[1][..n]]
    }

    pub fn submitted(&mut self) {
        let mut readers = if self.now.empty() {
            0
        } else {
            1 << self.now.lane
        };
        if let Some(p) = self.old {
            readers |= 1 << p.lane;
        }
        self.shared.readers.store(readers, Release);
        self.shared.progress.write(self.now);
        if let Some(boundary) = self.boundary.take() {
            if let Some(p) = boundary {
                self.shared.boundary.write(p);
                self.shared.request.store(DONE, Release);
            } else {
                self.shared.request.store(REJECTED, Release);
            }
        }
    }
}
