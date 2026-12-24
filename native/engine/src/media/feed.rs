//! 每个读者独占一个解码线程。生产者提前跨过文件末端，是否循环只由音频侧决定。
use crate::{media_decode::Decoder, Fault, Result};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU64, AtomicUsize, Ordering::*};
use std::sync::{mpsc, Arc};
use std::thread::{self, JoinHandle};
use std::time::Duration;

pub(super) struct Lane {
    pcm: Box<[AtomicU64]>,
    head: AtomicUsize,
    tail: AtomicUsize,
    pub failed: AtomicBool,
}

impl Lane {
    pub fn new(rate: u32) -> Arc<Self> {
        let capacity = (rate as usize * 2).next_power_of_two();
        Arc::new(Self {
            pcm: (0..capacity).map(|_| AtomicU64::new(0)).collect(),
            head: AtomicUsize::new(0),
            tail: AtomicUsize::new(0),
            failed: AtomicBool::new(false),
        })
    }

    fn depth(&self) -> usize {
        self.tail
            .load(Relaxed)
            .wrapping_sub(self.head.load(Acquire))
    }

    fn append(&self, frames: &[[f32; 2]]) {
        let tail = self.tail.load(Relaxed);
        for (i, [l, r]) in frames.iter().enumerate() {
            let bits = u64::from(l.to_bits()) | (u64::from(r.to_bits()) << 32);
            self.pcm[tail.wrapping_add(i) & (self.pcm.len() - 1)].store(bits, Relaxed);
        }
        self.tail.store(tail.wrapping_add(frames.len()), Release);
    }

    // 只有一个音频消费者，绝不自旋等待解码器。
    pub fn next(&self) -> Option<[f32; 2]> {
        let head = self.head.load(Relaxed);
        if self.tail.load(Acquire) == head {
            return None;
        }
        let pair = self.pcm[head & (self.pcm.len() - 1)].load(Relaxed);
        self.head.store(head.wrapping_add(1), Release);
        Some([
            f32::from_bits(pair as u32),
            f32::from_bits((pair >> 32) as u32),
        ])
    }
}

pub(super) struct Feed {
    pub path: PathBuf,
    pub offset: u64,
    pub duration: u64,
    cancel: Arc<AtomicBool>,
    ready: mpsc::Receiver<Result<u64>>,
    job: Option<JoinHandle<()>>,
}

impl Feed {
    pub fn spawn(lane: Arc<Lane>, path: PathBuf, offset: u64, rate: u32) -> Result<Self> {
        // 仅在旧线程已回收且消费者归还该槽后调用。
        lane.head.store(0, Relaxed);
        lane.tail.store(0, Relaxed);
        lane.failed.store(false, Relaxed);
        let cancel = Arc::<AtomicBool>::default();
        let stop = cancel.clone();
        let file = path.clone();
        let (tx, ready) = mpsc::sync_channel(1);
        let job = thread::Builder::new()
            .name("audiolens-decode".into())
            .spawn(move || {
                if let Err(reason) = run(&file, rate, offset, &lane, &stop, &tx) {
                    lane.failed.store(true, Release);
                    let _ = tx.try_send(Err(reason));
                }
            })
            .map_err(|_| Fault::Overload)?;
        Ok(Self {
            path,
            offset,
            duration: 0,
            cancel,
            ready,
            job: Some(job),
        })
    }

    pub fn poll(&mut self) -> Result<bool> {
        if self.duration > 0 {
            return Ok(true);
        }
        match self.ready.try_recv() {
            Ok(result) => self.duration = result?,
            Err(mpsc::TryRecvError::Empty) => return Ok(false),
            Err(_) => return Err(Fault::IncompleteSession),
        }
        Ok(true)
    }

    pub fn retire(&self) -> bool {
        self.cancel.store(true, Release);
        self.job.as_ref().is_none_or(JoinHandle::is_finished)
    }
}

impl Drop for Feed {
    fn drop(&mut self) {
        self.cancel.store(true, Release);
        if let Some(job) = self.job.take() {
            let _ = job.join();
        }
    }
}

fn run(
    path: &Path,
    rate: u32,
    offset: u64,
    lane: &Lane,
    stop: &AtomicBool,
    tx: &mpsc::SyncSender<Result<u64>>,
) -> Result<()> {
    // Decoder 持有只读文件租约，定位与循环必须回到同一素材。
    let mut source = Decoder::open_cancellable(path, rate, stop)?;
    let duration = source.duration();
    if duration == 0 || offset >= duration {
        return Err(Fault::InvalidParam);
    }
    let mut block = vec![[0.; 2]; 4096];
    // 短片最多缓存两秒，避免几十帧的片段反复创建解码器。
    let mut short = if duration <= u64::from(rate) * 2 {
        Vec::with_capacity(duration as usize)
    } else {
        Vec::new()
    };
    let mut pos = 0u64;
    let mut skip = offset;
    let mut ready = false;
    while !stop.load(Acquire) {
        let depth = lane.depth();
        if !ready && depth >= rate as usize / 2 {
            tx.try_send(Ok(duration)).map_err(|_| Fault::Internal)?;
            ready = true;
        }
        let free = lane.pcm.len() - depth;
        if free < block.len() {
            thread::sleep(Duration::from_millis(3));
            continue;
        }
        if pos == duration {
            if source.read(&mut block[..1])? != 0 {
                return Err(Fault::IncompleteSession);
            }
            if !short.is_empty() {
                while !stop.load(Acquire) {
                    if !ready && lane.depth() >= rate as usize / 2 {
                        tx.try_send(Ok(duration)).map_err(|_| Fault::Internal)?;
                        ready = true;
                    }
                    if lane.pcm.len() - lane.depth() < block.len() {
                        thread::sleep(Duration::from_millis(3));
                        continue;
                    }
                    for frame in &mut block {
                        if pos == duration {
                            pos = 0;
                        }
                        *frame = short[pos as usize];
                        pos += 1;
                    }
                    lane.append(&block);
                }
                break;
            }
            source.rewind()?;
            pos = 0;
        }
        let n = source.read(&mut block)?;
        if n == 0 || n as u64 > duration - pos {
            return Err(Fault::IncompleteSession);
        }
        if short.capacity() > 0 {
            short.extend_from_slice(&block[..n]);
        }
        let drop_frames = skip.min(n as u64);
        skip -= drop_frames;
        lane.append(&block[drop_frames as usize..n]);
        pos += n as u64;
    }
    Ok(())
}
