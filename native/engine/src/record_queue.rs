//! 六轨共用一条帧线。音频侧只写预分配的环，写盘侧独立提交 WAV、事件与索引。
mod journal;
mod live;
use crate::mixer::{Bus, Input, Mixer, Tap};
use crate::recorder::{Config, Failure, Planes, Session, Writer};
pub(crate) use live::{connect, TapWriter};
pub use live::{Action, Clock, Deck, Meter};
use std::io;
use std::path::Path;
use std::sync::atomic::{
    AtomicBool, AtomicU32, AtomicU64, AtomicUsize,
    Ordering::{Acquire, Relaxed, Release},
};
use std::sync::Arc;
use std::thread::{self, JoinHandle};
use std::time::Duration;

const AUDIO: u32 = 0;
const PAUSE: u32 = 1;
const RESUME: u32 = 2;
const STOP: u32 = 1;
const OVERLOAD: u32 = 2;
const DISCONTINUITY: u32 = 3;
const CANCEL: u32 = 4;
const INVALID: u32 = 5;
const BATCH: usize = 2048;

#[derive(Default)]
struct Frame {
    samples: [AtomicU32; 12],
    kind: AtomicU32,
    at: AtomicU64,
}

struct Ring {
    queue: Box<[Frame]>,
    head: AtomicUsize,
    tail: AtomicUsize,
    end: AtomicU32,
    position: AtomicU64,
    missing: AtomicU64,
    failed: AtomicBool,
}

impl Ring {
    fn slot(&self, i: usize) -> &Frame {
        &self.queue[i & (self.queue.len() - 1)]
    }
}

/// 唯一生产者，没有 Clone。将所有权留在宿主，停止音频后在控制侧回收。
pub struct Sender {
    ring: Arc<Ring>,
    next: u64,
    paused: bool,
    max_depth: usize,
    last_depth: usize,
    staged: Option<usize>,
}

pub struct Recording {
    thread: JoinHandle<io::Result<Session>>,
}

impl Recording {
    /// 在控制线程创建。合并同一次录制的所有轨道，额外预留暂停和继续的控制位置。
    pub fn start(root: &Path, id: &str, config: Config) -> io::Result<(Sender, Self)> {
        let writer = Writer::create(root, id, config)?;
        let (sender, ring) = pair(config.rate, config.start_frame);
        let thread = thread::Builder::new()
            .name("audiolens-recorder".into())
            .spawn(move || {
                let status = consume(&ring, writer, None);
                if status.is_err() {
                    ring.failed.store(true, Release);
                }
                status
            })?;
        Ok((sender, Self { thread }))
    }

    /// 发送 stop/取消后，只在非实时线程等待回读校验。
    pub fn join(self) -> io::Result<Session> {
        self.thread
            .join()
            .map_err(|_| io::Error::other("录音线程未正常返回"))?
    }
}

fn pair(rate: u32, at: u64) -> (Sender, Arc<Ring>) {
    let n = (rate as usize * 2 + 1024).next_power_of_two();
    let ring = Arc::new(Ring {
        queue: (0..n).map(|_| Frame::default()).collect(),
        head: AtomicUsize::new(0),
        tail: AtomicUsize::new(0),
        end: AtomicU32::new(0),
        position: AtomicU64::new(at),
        missing: AtomicU64::new(0),
        failed: AtomicBool::new(false),
    });
    (
        Sender {
            ring: ring.clone(),
            next: at,
            paused: false,
            max_depth: 0,
            last_depth: 0,
            staged: None,
        },
        ring,
    )
}

impl Sender {
    pub fn capacity(&self) -> usize {
        self.ring.queue.len()
    }
    pub fn depth(&self) -> usize {
        self.tail().wrapping_sub(self.ring.head.load(Acquire))
    }
    fn tail(&self) -> usize {
        self.staged.unwrap_or_else(|| self.ring.tail.load(Relaxed))
    }
    fn publish(&mut self, next: usize) {
        if self.staged.is_some() {
            self.staged = Some(next);
        } else {
            self.ring.tail.store(next, Release);
        }
    }
    pub fn last_depth(&self) -> usize {
        self.last_depth
    }
    pub fn high_water(&self) -> usize {
        self.max_depth
    }
    pub fn stopped(&self) -> bool {
        self.ring.end.load(Acquire) != 0 || self.ring.failed.load(Acquire)
    }
    /// 直接读取混音器上游的四份平面。禁止把限幅后的声道复制为干轨。
    pub fn mixed_block(&mut self, inputs: [Input<'_>; 4], mixer: &Mixer) -> Result<(), Failure> {
        if self.paused {
            return Ok(());
        }
        let mix = mixer.output(Bus::Record);
        let n = mix[0].len();
        let mut planes = [mix; 6];
        for (channel, input) in inputs.into_iter().enumerate() {
            planes[channel] = match input {
                Input::Mono(x) => [x, x],
                Input::Stereo(l, r) => [l, r],
                Input::Missing => {
                    self.terminate(DISCONTINUITY, n as u64);
                    return Err(Failure::Discontinuity);
                }
            };
        }
        let Some(voice) = mixer.tap(0, Tap::Processed) else {
            self.terminate(DISCONTINUITY, n as u64);
            return Err(Failure::Discontinuity);
        };
        planes[4] = voice;
        self.push(mixer.frame().saturating_sub(n as u64), planes)
    }
    fn terminate(&mut self, reason: u32, missing: u64) {
        if self.stopped() {
            return;
        }
        self.ring.position.store(self.next, Relaxed);
        self.ring.missing.store(missing, Relaxed);
        self.ring.end.store(reason, Release);
    }
    fn reserve(&mut self, n: usize, missing: u64) -> Result<usize, Failure> {
        if self.stopped() {
            return Err(Failure::IncompleteSession);
        }
        let depth = self.depth();
        if n > self.capacity() - depth {
            self.terminate(OVERLOAD, missing);
            return Err(Failure::Overload);
        }
        self.last_depth = depth + n;
        self.max_depth = self.max_depth.max(self.last_depth);
        Ok(self.tail())
    }
    pub fn push(&mut self, at: u64, planes: Planes<'_>) -> Result<(), Failure> {
        let n = planes[0][0].len();
        if self.paused || at != self.next {
            self.terminate(DISCONTINUITY, at.saturating_sub(self.next));
            return Err(Failure::Discontinuity);
        }
        if n == 0
            || n > BATCH
            || at.checked_add(n as u64).is_none()
            || planes.iter().flatten().any(|p| p.len() != n)
        {
            self.terminate(INVALID, 0);
            return Err(Failure::InvalidPcm);
        }
        let tail = self.reserve(n, n as u64)?;
        for i in 0..n {
            let frame = self.ring.slot(tail.wrapping_add(i));
            frame.kind.store(AUDIO, Relaxed);
            frame.at.store(at + i as u64, Relaxed);
            for (sample, plane) in frame.samples.iter().zip(planes.iter().flatten()) {
                if !plane[i].is_finite() {
                    self.terminate(INVALID, n as u64);
                    return Err(Failure::InvalidPcm);
                }
                sample.store(plane[i].to_bits(), Relaxed);
            }
        }
        self.next += n as u64;
        // 一次发布整块，不能让消费者看见只写了部分声道的数据。
        self.publish(tail.wrapping_add(n));
        Ok(())
    }
    pub fn set_paused(&mut self, at: u64, paused: bool) -> Result<(), Failure> {
        if self.paused == paused || at < self.next || (paused && at != self.next) {
            return Err(Failure::Discontinuity);
        }
        let tail = self.reserve(1, 0)?;
        let frame = self.ring.slot(tail);
        frame.at.store(at, Relaxed);
        frame
            .kind
            .store(if paused { PAUSE } else { RESUME }, Relaxed);
        self.paused = paused;
        self.next = at;
        self.publish(tail.wrapping_add(1));
        Ok(())
    }
    pub fn stop(&mut self, at: u64) -> Result<(), Failure> {
        if self.stopped() {
            return Err(Failure::IncompleteSession);
        }
        if at < self.next || (!self.paused && at != self.next) {
            self.terminate(DISCONTINUITY, at.saturating_sub(self.next));
            return Err(Failure::Discontinuity);
        }
        self.next = at;
        self.terminate(STOP, 0);
        Ok(())
    }
    pub fn cancel(&mut self) {
        self.terminate(CANCEL, 0);
    }
}
impl Drop for Sender {
    fn drop(&mut self) {
        self.cancel();
    }
}

fn consume(
    ring: &Ring,
    mut writer: Writer,
    mut journal: Option<journal::Journal>,
) -> io::Result<Session> {
    let mut scratch: [[Vec<f32>; 2]; 6] =
        std::array::from_fn(|_| std::array::from_fn(|_| vec![0.; BATCH]));
    let mut head = 0usize;
    loop {
        // 先读结束标记，再读已发布帧。观察到停止时必须耗尽之前已经发布的所有块。
        let end = ring.end.load(Acquire);
        let available = ring.tail.load(Acquire).wrapping_sub(head);
        if available == 0 {
            let missing = ring.missing.load(Relaxed);
            match end {
                STOP => return writer.finish(ring.position.load(Relaxed)),
                OVERLOAD => return writer.abort(Failure::Overload, missing),
                DISCONTINUITY => return writer.abort(Failure::Discontinuity, missing),
                CANCEL => return writer.abort(Failure::Cancelled, 0),
                INVALID => return writer.abort(Failure::InvalidPcm, missing),
                _ => {
                    thread::sleep(Duration::from_millis(2));
                    continue;
                }
            }
        }
        let item = ring.slot(head);
        let at = item.at.load(Relaxed);
        let mut n = 1;
        match item.kind.load(Relaxed) {
            PAUSE => writer.pause(at)?,
            RESUME => writer.resume(at)?,
            k if k != AUDIO => {
                let events = journal
                    .as_mut()
                    .ok_or_else(|| io::Error::other("无录制事件通道"))?;
                n = events.read(&mut writer, ring, head, available)?;
            }
            _ => {
                n = 0;
                while n < available.min(BATCH) {
                    let frame = ring.slot(head.wrapping_add(n));
                    if frame.kind.load(Relaxed) != AUDIO {
                        break;
                    }
                    if frame.at.load(Relaxed) != at + n as u64 {
                        return writer.abort(Failure::Discontinuity, 0);
                    }
                    for (plane, sample) in scratch.iter_mut().flatten().zip(&frame.samples) {
                        plane[n] = f32::from_bits(sample.load(Relaxed));
                    }
                    n += 1;
                }
                writer.push(
                    at,
                    std::array::from_fn(|i| [&scratch[i][0][..n], &scratch[i][1][..n]]),
                )?;
            }
        }
        head = head.wrapping_add(n);
        ring.head.store(head, Release);
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn full_queue_stops_before_overwriting_or_splitting_a_block() {
        let (mut sender, ring) = pair(48000, 0);
        let track = [0.25; BATCH];
        let planes = [[&track[..]; 2]; 6];
        let capacity = sender.capacity();
        for i in (0..capacity).step_by(BATCH) {
            sender.push(i as u64, planes).unwrap();
        }
        assert_eq!(sender.depth(), capacity);
        assert_eq!(sender.push(capacity as u64, planes), Err(Failure::Overload));
        assert_eq!(ring.missing.load(Relaxed), BATCH as u64);
        assert_eq!(ring.slot(0).at.load(Relaxed), 0);
        assert_eq!(ring.end.load(Acquire), OVERLOAD);
    }
}
