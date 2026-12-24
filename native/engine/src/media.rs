//! 本机文件播放传输。控制侧负责预读，两条预分配队列允许旧源在切换期间继续播放。
mod feed;
mod render;
#[cfg(test)]
mod tests;

use crate::{Fault, Result};
use feed::{Feed, Lane};
pub(crate) use render::Reader;
use serde_json::{json, Value};
use std::path::PathBuf;
use std::sync::atomic::{AtomicU32, AtomicU64, Ordering::*};
use std::sync::Arc;

const EMPTY: u32 = 0;
const PLAYING: u32 = 1;
const PAUSED: u32 = 2;
const ENDED: u32 = 3;
const FAULTED: u32 = 4;
const LOAD: u32 = 1;
const PAUSE: u32 = 2;
const PLAY: u32 = 3;
const SEEK: u32 = 4;
const LOOP: u32 = 5;
const UNLOAD: u32 = 6;
const DONE: u32 = 7;
const REJECTED: u32 = 8;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Action {
    Load { demo: bool },
    Pause,
    Play,
    Seek(u64),
    Loop(bool),
    Unload,
}

#[derive(Default, Clone, Copy, Debug, PartialEq, Eq)]
pub struct Position {
    lane: usize,
    source: u32,
    state: u32,
    position: u64,
    duration: u64,
    looping: bool,
    cycle: u64,
    underruns: u64,
    failed_read: bool,
    pub version: u64,
    pub applied: u64,
}

impl Position {
    pub fn empty(self) -> bool {
        self.state == EMPTY
    }
    pub fn changed(self, previous: Self) -> bool {
        self.state != previous.state || self.version != previous.version
    }
    pub fn payload(self, suppressed: bool) -> Value {
        let source = ["none", "demo", "file"][self.source as usize];
        let state = ["empty", "playing", "paused", "ended", "faulted"][self.state as usize];
        let error = (self.state == FAULTED).then_some(if self.failed_read {
            Fault::IncompleteSession
        } else {
            Fault::Overload
        });
        json!({"version":self.version,"source":source,"state":state,
            "position":self.position.to_string(),"duration":self.duration.to_string(),
            "loop":self.looping,"appliedFrame":self.applied.to_string(),
            "underruns":self.underruns,"outputSuppressed":suppressed,"error":error})
    }
    fn permitted(self, action: Action) -> bool {
        match action {
            Action::Load { .. } => true,
            Action::Unload => !self.empty(),
            Action::Pause => self.state == PLAYING,
            Action::Play => matches!(self.state, PAUSED | ENDED),
            Action::Loop(_) => matches!(self.state, PLAYING | PAUSED),
            Action::Seek(offset) => !self.empty() && offset < self.duration,
        }
    }
    fn needs_feed(self, action: Action) -> bool {
        matches!(action, Action::Load { .. } | Action::Seek(_))
            || (action == Action::Play && self.state == ENDED)
    }
}

// 单写者，读取跨越驱动边界时控制线程留到下一轮。实时线程从不重试或等待。
#[derive(Default)]
struct Report {
    sequence: AtomicU64,
    data: [AtomicU64; 11],
}
impl Report {
    fn write(&self, p: Position) {
        self.sequence.fetch_add(1, SeqCst);
        let values = [
            p.lane as u64,
            p.source.into(),
            p.state.into(),
            p.position,
            p.duration,
            p.looping.into(),
            p.cycle,
            p.underruns,
            p.failed_read.into(),
            p.version,
            p.applied,
        ];
        for (word, value) in self.data.iter().zip(values) {
            word.store(value, SeqCst);
        }
        self.sequence.fetch_add(1, SeqCst);
    }
    fn read(&self) -> Option<Position> {
        let v = self.sequence.load(SeqCst);
        if v & 1 != 0 {
            return None;
        }
        let d = self.data.each_ref().map(|word| word.load(SeqCst));
        (self.sequence.load(SeqCst) == v).then_some(Position {
            lane: d[0] as usize,
            source: d[1] as u32,
            state: d[2] as u32,
            position: d[3],
            duration: d[4],
            looping: d[5] != 0,
            cycle: d[6],
            underruns: d[7],
            failed_read: d[8] != 0,
            version: d[9],
            applied: d[10],
        })
    }
}

struct Shared {
    lanes: [Arc<Lane>; 2],
    readers: AtomicU32,
    request: AtomicU32,
    expected: AtomicU32,
    next: Report,
    boundary: Report,
    progress: Report,
}

pub struct Player {
    shared: Arc<Shared>,
    rate: u32,
    feeds: [Option<Feed>; 2],
    staging: Option<(Action, usize)>,
    current: Position,
    suppressed: bool,
}

pub(crate) fn pair(rate: u32, suppressed: bool) -> (Player, Reader) {
    let shared = Arc::new(Shared {
        lanes: std::array::from_fn(|_| Lane::new(rate)),
        readers: AtomicU32::new(0),
        request: AtomicU32::new(0),
        expected: AtomicU32::new(0),
        next: Report::default(),
        boundary: Report::default(),
        progress: Report::default(),
    });
    let reader = Reader::new(shared.clone(), rate);
    (
        Player {
            shared,
            rate,
            feeds: [None, None],
            staging: None,
            current: Position::default(),
            suppressed,
        },
        reader,
    )
}

impl Player {
    pub fn current(&self) -> Position {
        self.current
    }
    pub fn suppressed(&self) -> bool {
        self.suppressed
    }
    pub fn pending(&self) -> bool {
        self.shared.request.load(Acquire) != 0
    }

    fn reap(&mut self) {
        let readers = self.shared.readers.load(Acquire);
        for (index, feed) in self.feeds.iter_mut().enumerate() {
            if self.staging.is_some_and(|(_, lane)| lane == index) || readers & (1 << index) != 0 {
                continue;
            }
            if feed.as_ref().is_some_and(Feed::retire) {
                *feed = None;
            }
        }
    }

    pub fn prepare(&mut self, action: Action, file: Option<PathBuf>) -> Result<()> {
        if self.pending() || self.staging.is_some() || !self.current.permitted(action) {
            return Err(Fault::RevisionConflict);
        }
        if !self.current.needs_feed(action) {
            return Err(Fault::InvalidParam);
        }
        self.reap();
        let lane = self
            .feeds
            .iter()
            .position(Option::is_none)
            .ok_or(Fault::DeviceBusy)?;
        let offset = if let Action::Seek(n) = action { n } else { 0 };
        let path = match (action, file) {
            (Action::Load { .. }, Some(path)) => path,
            (Action::Seek(_) | Action::Play, None) => self.feeds[self.current.lane]
                .as_ref()
                .ok_or(Fault::IncompleteSession)?
                .path
                .clone(),
            _ => return Err(Fault::InvalidParam),
        };
        self.feeds[lane] = Some(Feed::spawn(
            self.shared.lanes[lane].clone(),
            path,
            offset,
            self.rate,
        )?);
        self.staging = Some((action, lane));
        Ok(())
    }

    pub fn prepared(&mut self) -> Result<bool> {
        let (_, index) = self.staging.ok_or(Fault::RevisionConflict)?;
        if self.shared.lanes[index].failed.load(Acquire) {
            let _ = self.feeds[index].as_mut().ok_or(Fault::Internal)?.poll()?;
            return Err(Fault::IncompleteSession);
        }
        self.feeds[index].as_mut().ok_or(Fault::Internal)?.poll()
    }

    pub fn discard(&mut self) {
        if !self.pending() {
            self.staging = None;
            self.reap();
        }
    }

    pub fn submit(&mut self, action: Action) -> Result<()> {
        let mut p = self.current;
        if self.pending() || !p.permitted(action) || p.version >= (1 << 53) - 1 {
            return Err(Fault::RevisionConflict);
        }
        if p.needs_feed(action) {
            let (expected, lane) = self.staging.ok_or(Fault::RevisionConflict)?;
            if action != expected || !self.prepared()? {
                return Err(Fault::RevisionConflict);
            }
            let feed = self.feeds[lane].as_ref().ok_or(Fault::Internal)?;
            if !matches!(action, Action::Load { .. }) && p.duration != feed.duration {
                return Err(Fault::IncompleteSession);
            }
            p.lane = lane;
            p.duration = feed.duration;
            p.position = feed.offset;
            p.cycle = 0;
        } else if self.staging.is_some() {
            return Err(Fault::DeviceBusy);
        }
        let op = match action {
            Action::Load { demo } => {
                p.source = if demo { 1 } else { 2 };
                p.state = PLAYING;
                p.looping = false;
                p.failed_read = false;
                LOAD
            }
            Action::Pause => {
                p.state = PAUSED;
                PAUSE
            }
            Action::Play => {
                p.state = PLAYING;
                PLAY
            }
            Action::Seek(_) => {
                p.failed_read = false;
                if p.state != PLAYING {
                    p.state = PAUSED;
                }
                SEEK
            }
            Action::Loop(value) => {
                p.looping = value;
                LOOP
            }
            Action::Unload => {
                p = Position {
                    version: p.version,
                    underruns: p.underruns,
                    ..Position::default()
                };
                UNLOAD
            }
        };
        p.version += 1;
        self.shared.next.write(p);
        self.shared.expected.store(self.current.state, Relaxed);
        self.shared.request.store(op, Release);
        Ok(())
    }

    /// 只有 ReleaseBuffer 成功后才能返回操作边界。进度快照可以比该边界更靠后。
    pub fn poll(&mut self) -> Result<Option<Position>> {
        let op = self.shared.request.load(Acquire);
        let Some(progress) = self.shared.progress.read() else {
            return Ok(None);
        };
        if matches!(op, DONE | REJECTED) {
            self.current = progress;
            self.staging = None;
            self.shared.request.store(0, Release);
            self.reap();
            if op == REJECTED {
                return Err(Fault::RevisionConflict);
            }
            return self.shared.boundary.read().map(Some).ok_or(Fault::Internal);
        }
        if progress.version == self.current.version {
            self.current = progress;
        }
        if op == 0 {
            self.reap();
        }
        Ok(None)
    }
}
