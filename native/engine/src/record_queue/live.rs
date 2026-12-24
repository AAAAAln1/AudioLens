//! 常驻引擎中的录制交接。音频侧独占 Sender；只有写盘线程已退出并确认停录后才重用环。
pub use super::journal::Clock;
use super::journal::{Journal, MUTE, PATCH};
use super::{consume, pair, Config, Failure, Input, Mixer, Recording, Ring, Sender, Writer, STOP};
use crate::mixer::{Bus, Tap, LATENCY_FRAMES};
use crate::recorder::Status;
use crate::transaction::AppliedReceipt;
use crate::{Fault, Result};
use serde_json::{json, Value};
use std::path::Path;
use std::sync::atomic::{AtomicBool, AtomicU32, AtomicU64, AtomicUsize, Ordering::*};
use std::sync::{mpsc, Arc};
use std::thread;

#[derive(Clone, Copy, Debug, PartialEq, Eq, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
#[repr(u32)]
pub enum Action {
    StartRecording = 1,
    PauseRecording,
    ResumeRecording,
    StopRecording,
}
use Action::*;

#[derive(Default)]
struct Shared {
    request: AtomicU32,
    initialized: AtomicBool,
    started: AtomicU64,
    applied: AtomicU64,
    applied_frames: AtomicU64,
    frames: AtomicU64,
    peak: AtomicUsize,
}

pub struct Meter {
    pub start: u64,
    pub applied: u64,
    pub applied_frames: u64,
    pub frames: u64,
    pub capacity: usize,
    pub queued: usize,
    pub peak: usize,
}

pub struct Deck {
    ring: Arc<Ring>,
    shared: Arc<Shared>,
    rate: u32,
    source: Option<(u32, usize)>,
    job: Option<Recording>,
    changes: Option<mpsc::SyncSender<(u64, Value)>>,
    opening: bool,
    pending: Option<Action>,
    paused: bool,
    fault: Option<Fault>,
}

pub(crate) struct TapWriter {
    tx: Sender,
    source: Option<(u32, usize)>,
    shared: Arc<Shared>,
    live: bool,
    emergency: bool,
    wait: Option<(u64, usize)>,
    boundary: Option<(u32, u64, u64)>,
    frames: u64,
}

pub(crate) fn connect(rate: u32, source: Option<(u32, usize)>) -> (Deck, TapWriter) {
    // 同环包含主时钟和原始时钟；为每个采集包的头、映射和自动化另留余量。
    let (tx, ring) = pair(rate + source.map_or(0, |s| s.0) + 2048, 0);
    ring.end.store(STOP, Relaxed);
    let shared = Arc::<Shared>::default();
    let deck = Deck {
        ring,
        shared: shared.clone(),
        rate,
        source,
        job: None,
        changes: None,
        opening: false,
        pending: None,
        paused: false,
        fault: None,
    };
    let tap = TapWriter {
        tx,
        source,
        shared,
        live: false,
        emergency: false,
        wait: None,
        boundary: None,
        frames: 0,
    };
    (deck, tap)
}

fn fault(f: Failure) -> Fault {
    match f {
        Failure::StorageFull => Fault::StorageFull,
        Failure::PermissionDenied => Fault::PermissionDenied,
        Failure::Overload => Fault::Overload,
        Failure::WriteStall => Fault::WriteStall,
        _ => Fault::IncompleteSession,
    }
}

impl Deck {
    pub fn meter(&self) -> Meter {
        let head = self.ring.head.load(Acquire);
        let queued = self
            .ring
            .tail
            .load(Acquire)
            .wrapping_sub(head)
            .min(self.ring.queue.len());
        Meter {
            start: self.shared.started.load(Acquire),
            applied: self.shared.applied.load(Acquire),
            applied_frames: self.shared.applied_frames.load(Acquire),
            frames: self.shared.frames.load(Acquire),
            capacity: self.ring.queue.len(),
            queued,
            peak: self.shared.peak.load(Acquire).max(queued),
        }
    }
    pub fn start(&mut self, root: &Path, id: &str, epoch: u32, graph: Value) -> Result<()> {
        if self.fault.is_some() || self.job.is_some() || self.pending.is_some() {
            return Err(Fault::DeviceBusy);
        }
        let config = Config {
            rate: self.rate,
            epoch,
            start_frame: 0,
            latency_frames: [0, 0, 0, 0, 0, LATENCY_FRAMES as u32],
        };
        let ring = self.ring.clone();
        let shared = self.shared.clone();
        let source = self.source;
        let root = root.to_owned();
        let id = id.to_owned();
        let (tx, changes) = mpsc::sync_channel(512);
        ring.head.store(0, Relaxed);
        ring.tail.store(0, Relaxed);
        ring.end.store(0, Release);
        ring.failed.store(false, Release);
        shared.initialized.store(false, Relaxed);
        shared.frames.store(0, Relaxed);
        shared.started.store(0, Relaxed);
        shared.applied.store(0, Relaxed);
        shared.peak.store(0, Relaxed);
        let thread = thread::Builder::new()
            .name("audiolens-take".into())
            .spawn(move || {
                let result = Writer::prepare(&root, &id, config, source).and_then(|writer| {
                    shared.initialized.store(true, Release);
                    consume(&ring, writer, Some(Journal { graph, changes }))
                });
                if result.is_err() {
                    ring.failed.store(true, Release);
                }
                result
            })
            .map_err(|_| Fault::Overload)?;
        self.job = Some(Recording { thread });
        self.pending = Some(StartRecording);
        self.opening = true;
        self.changes = Some(tx);
        self.paused = false;
        Ok(())
    }

    pub fn request(&mut self, action: Action) -> Result<()> {
        if self.pending.is_some()
            || self.job.is_none()
            || !matches!(
                (action, self.paused),
                (PauseRecording, false) | (ResumeRecording, true) | (StopRecording, _)
            )
        {
            return Err(Fault::RevisionConflict);
        }
        self.pending = Some(action);
        self.shared.request.store(action as u32, Release);
        Ok(())
    }

    pub fn patch(&mut self, receipt: &AppliedReceipt) {
        if let Some(tx) = &self.changes {
            let data =
                json!({"revision":receipt.revision,"effectiveValues":receipt.effective_values});
            let delivered = receipt
                .applied_frame
                .parse()
                .is_ok_and(|frame| tx.try_send((frame, data)).is_ok());
            // 控制元数据不能丢失。关闭值通道令写盘者拒绝封存，不中断正在使用的监听。
            if !delivered {
                self.changes = None;
            }
        }
    }

    fn collect(&mut self) -> Result<()> {
        self.changes = None;
        let Some(job) = self.job.take() else {
            return self.fault.map_or(Ok(()), Err);
        };
        let result = job
            .join()
            .map_err(|e| fault(Failure::from_io(&e)))
            .and_then(|s| {
                if s.status == Status::Complete && s.frames == self.meter().frames {
                    Ok(())
                } else {
                    Err(s.failure.map_or(Fault::IncompleteSession, fault))
                }
            });
        self.fault = result.err();
        result
    }

    /// 只在后台线程已结束后收割，长录封段/回读期间仍可静音和查询。
    pub fn poll(&mut self) -> Result<Option<Action>> {
        let done = self.job.as_ref().is_some_and(|j| j.thread.is_finished());
        if done && self.ring.end.load(Acquire) != STOP {
            self.opening = false;
            self.pending = None;
            self.shared.request.store(0, Release);
            self.collect()?;
            return Err(Fault::IncompleteSession);
        }
        if self.opening && self.shared.initialized.load(Acquire) {
            self.opening = false;
            self.shared.request.store(StartRecording as u32, Release);
        }
        if self.opening || self.shared.request.load(Acquire) != 0 {
            return Ok(None);
        }
        if let Some(action) = self.pending {
            if action != StopRecording
                && (self.ring.failed.load(Acquire) || self.ring.end.load(Acquire) != 0)
            {
                return Ok(None);
            }
            if action == StopRecording {
                if !done {
                    return Ok(None);
                }
                self.pending = None;
                self.collect()?;
                return Ok(Some(action));
            }
            self.paused = action == PauseRecording;
        }
        Ok(self.pending.take())
    }

    /// 仅在音频线程退出后调用，处理还没有拿到首个回调的准备中任务。
    pub(crate) fn close(&mut self) -> Result<()> {
        if self.job.is_some() && self.ring.end.load(Acquire) == 0 {
            self.ring.end.store(super::CANCEL, Release);
        }
        self.collect()
    }
}

impl TapWriter {
    pub(crate) fn input(
        &mut self,
        at: u64,
        pcm: Option<&[f32]>,
        channels: usize,
        n: usize,
        clock: Clock,
    ) {
        if (self.live && !self.tx.paused) || self.wait.is_some() {
            if self.source.is_none_or(|s| s.1 != channels) {
                self.tx.terminate(super::DISCONTINUITY, 0);
                return;
            }
            let _ = self.tx.capture(at, pcm, channels, n, clock);
        }
    }

    pub(crate) fn begin(
        &mut self,
        at: u64,
        muted: bool,
        patch: bool,
        input: u64,
        depth: usize,
        ppm: f64,
    ) {
        let action = self.shared.request.load(Acquire);
        if action == 0 && !self.live {
            return;
        }
        // 图块、自动化与暂停边界都要等到驱动成功归还缓冲后再发布。
        if self.wait.is_none() {
            self.tx.staged = Some(self.tx.ring.tail.load(Relaxed));
        }
        if action != 0 {
            let start = action == StartRecording as u32;
            let resume = action == ResumeRecording as u32;
            let result = if start || resume {
                if muted {
                    self.tx.cancel();
                    return;
                }
                // 批准后的首个完整采集包起保留原始预卷。先占录制边界槽，不把旧设备缓存或暂停期间的包发布到新段。
                if self.wait.is_none() {
                    let index = self.tx.tail();
                    let result = if start {
                        self.tx.begin(at)
                    } else {
                        self.tx.mark(super::RESUME, at, &[])
                    };
                    if result.is_err() {
                        self.tx.cancel();
                        return;
                    }
                    if let Some((rate, _)) = self.source {
                        self.wait = Some((input.saturating_add(u64::from(rate / 100) + 32), index));
                    }
                }
                if let Some((mark, index)) = self.wait {
                    if input.saturating_sub(depth as u64) < mark {
                        return;
                    }
                    self.tx.ring.slot(index).at.store(at, Relaxed);
                    self.wait = None;
                }
                self.tx.next = at;
                self.tx.paused = false;
                if start {
                    self.frames = 0;
                    self.emergency = false;
                    self.live = true;
                    self.shared.started.store(at, Release);
                }
                Ok(())
            } else if action == StopRecording as u32 {
                self.live = false;
                Ok(())
            } else {
                self.tx.set_paused(at, !resume)
            };
            if result.is_err() {
                self.tx.cancel();
                return;
            }
            self.boundary = Some((action, at, self.frames));
        }
        if !self.live {
            return;
        }
        if patch {
            let _ = self.tx.mark(PATCH, at, &[]);
        }
        if muted && !self.emergency {
            let _ = self.tx.mark(MUTE, at, &[]);
            self.emergency = true;
        }
        if self.source.is_some() && !self.tx.paused {
            let _ = self
                .tx
                .mapping(input.saturating_sub(depth as u64), ppm, depth);
        }
    }

    #[cfg(windows)]
    pub(crate) fn media_clock(
        &mut self,
        at: u64,
        version: u64,
        position: u64,
        state: u32,
        cycle: u64,
        looping: bool,
    ) {
        if self.live && !self.tx.paused && !self.tx.stopped() && self.source.is_none() {
            let _ = self.tx.mark(
                super::journal::MEDIA,
                at,
                &[version, position, state.into(), cycle, looping.into()],
            );
        }
    }

    #[cfg(windows)]
    pub(crate) fn media_gap(&mut self, missing: u64) {
        if self.live && !self.tx.paused {
            self.tx.terminate(super::DISCONTINUITY, missing);
        }
    }

    pub(crate) fn rendered(&mut self, inputs: [Input<'_>; 4], mixer: &Mixer) {
        if !self.live || self.tx.paused || self.tx.stopped() {
            return;
        }
        let mix = mixer.output(Bus::Record);
        let n = mix[0].len();
        let result = if self.source.is_some() {
            let (Input::Stereo(l, r), Some(voice)) = (inputs[0], mixer.tap(0, Tap::Processed))
            else {
                self.tx.terminate(super::DISCONTINUITY, n as u64);
                return;
            };
            self.tx.push(
                mixer.frame() - n as u64,
                [[l, r], [l, r], [l, r], [l, r], voice, mix],
            )
        } else {
            self.tx.mixed_block(inputs, mixer)
        };
        if result.is_ok() {
            self.frames += n as u64;
        }
    }

    pub(crate) fn submitted(&mut self) {
        if self.wait.is_some() {
            return;
        }
        if let Some(tail) = self.tx.staged.take() {
            if !self.tx.stopped() {
                self.tx.publish(tail);
            }
        }
        if self.live {
            self.shared.frames.store(self.frames, Release);
            self.shared.peak.store(self.tx.high_water(), Release);
        }
        if let Some((action, at, frames)) = self.boundary.take() {
            // 回执给的是边界前累计的录音帧，不是控制线程读快照时又写入的几块。
            self.shared.applied_frames.store(frames, Release);
            if action == StopRecording as u32 {
                let _ = self.tx.stop(at);
            }
            self.shared.applied.store(at, Release);
            self.shared.request.store(0, Release);
        }
    }
    pub(crate) fn finish(&mut self, at: u64, success: bool) {
        if self.live && success {
            let _ = self.tx.stop(at);
        } else {
            self.tx.cancel();
        }
        self.live = false;
    }
}
