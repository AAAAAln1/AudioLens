//! 仅在非实时写盘线程调用。一个目录对应一个图采样率和 epoch，首取点可有独立时钟。
//! 输入依次为四路原声、处理人声、最终混音。单声道由调用方传入 [mono, mono]。
//! 不持有设备，不推测 DSP 状态。未正常关闭的目录只能按不完整录音恢复。
mod capture;
mod index;
mod wav;

use index::{publish, Log};
pub use index::{recover, LogInfo, Segment, Session, Status, Track};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::fs::{self, File};
use std::io::{self, Write};
use std::path::{Path, PathBuf};

pub const TRACKS: [&str; 6] = ["raw1", "raw2", "raw3", "raw4", "voice", "mix"];
pub type Planes<'a> = [[&'a [f32]; 2]; 6];

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "SCREAMING_SNAKE_CASE")]
pub enum Failure {
    Cancelled,
    StorageFull,
    PermissionDenied,
    WriteStall,
    Overload,
    Discontinuity,
    InvalidPcm,
    IncompleteSession,
}

impl Failure {
    pub fn from_io(error: &io::Error) -> Self {
        match error.kind() {
            io::ErrorKind::StorageFull | io::ErrorKind::QuotaExceeded => Self::StorageFull,
            io::ErrorKind::PermissionDenied => Self::PermissionDenied,
            io::ErrorKind::TimedOut | io::ErrorKind::WriteZero => Self::WriteStall,
            _ => Self::IncompleteSession,
        }
    }
}

fn invalid() -> io::Error {
    io::Error::new(io::ErrorKind::InvalidInput, "录音状态、帧位置或输入无效")
}

fn damaged() -> io::Error {
    io::Error::new(io::ErrorKind::InvalidData, "录音索引或文件校验失败")
}

/// 所有帧号均为左闭右开区间的边界。latency_frames 由实际图提供。
#[derive(Clone, Copy, Debug)]
pub struct Config {
    pub rate: u32,
    pub epoch: u32,
    pub start_frame: u64,
    pub latency_frames: [u32; 6],
}

#[derive(Serialize, Deserialize, Debug, Clone, Copy, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub enum Event {
    Graph,
    Patch,
    Device,
    Clock,
    Emergency,
    Anomaly,
    Marker,
}

pub struct Writer {
    dir: PathBuf,
    session: Session,
    events: Log,
    markers: Log,
    buffers: [Vec<u8>; 6],
    original: Vec<u8>,
    original_end: Option<u64>,
    source: u64,
    paused: bool,
    failed: Option<Failure>,
}

impl Writer {
    /// parent 是宿主授权的已有目录，id 为 take- 加 1 至 64 个小写十六进制字符或连字符。
    pub fn create(parent: &Path, id: &str, config: Config) -> io::Result<Self> {
        let mut writer = Self::prepare(parent, id, config, None)?;
        writer.begin(config.start_frame)?;
        Ok(writer)
    }

    pub(crate) fn prepare(
        parent: &Path,
        id: &str,
        config: Config,
        capture: Option<(u32, usize)>,
    ) -> io::Result<Self> {
        let mut session = Session::new(id, config)?;
        if let Some((rate, channels)) = capture {
            session.capture(rate, channels)?;
        }
        let dir = parent.join(id);
        fs::create_dir(&dir)?;
        fs::create_dir(dir.join("tracks"))?;
        for track in session.tracks.iter().chain(&session.source) {
            fs::create_dir(dir.join("tracks").join(&track.id))?;
        }
        Ok(Self {
            events: Log::create(&dir, "events.ndjson")?,
            markers: Log::create(&dir, "markers.ndjson")?,
            dir,
            session,
            buffers: std::array::from_fn(|_| Vec::with_capacity(config.rate as usize * 8)),
            original: Vec::with_capacity(capture.map_or(0, |(r, _)| r as usize * 8)),
            original_end: None,
            source: config.start_frame,
            paused: false,
            failed: None,
        })
    }

    pub(crate) fn begin(&mut self, at: u64) -> io::Result<()> {
        self.source = at;
        for track in &mut self.session.tracks {
            track.start_frame = at;
        }
        self.record("record", &())?;
        self.checkpoint()
    }

    pub fn position(&self) -> (u64, u64) {
        (self.source, self.session.frames + self.pending() as u64)
    }

    pub fn failure(&self) -> Option<&Failure> {
        self.failed.as_ref()
    }

    fn pending(&self) -> usize {
        self.buffers[0].len() / 8
    }

    // 一次 I/O 失败后禁止继续推进内存索引，磁盘上的最后一次提交仍可只读打开。
    fn run<T>(&mut self, op: impl FnOnce(&mut Self) -> io::Result<T>) -> io::Result<T> {
        if self.failed.is_some() {
            return Err(io::Error::other("录音已中止，请恢复已提交数据"));
        }
        op(self).inspect_err(|e| {
            if self.failed.is_none() {
                let failure = Failure::from_io(e);
                self.failed = Some(failure);
                // 目录仍可写时额外保存原因，绝不拿可能只写完部分轨道的内存索引覆盖提交。
                let _ = index::note_failure(&self.dir, failure);
            }
        })
    }

    fn record(&mut self, kind: &str, data: &impl Serialize) -> io::Result<()> {
        let (source, frame) = self.position();
        let log = if kind == "marker" {
            &mut self.markers
        } else {
            &mut self.events
        };
        log.append(source, frame, kind, data)
    }

    /// 在生效边界调用，跨越边界的块应由上游切开。data 仅传入宿主已校验和脱敏的数据。
    pub fn event(&mut self, frame: u64, kind: Event, data: &serde_json::Value) -> io::Result<()> {
        if frame < self.source || (!self.paused && frame != self.source) || !data.is_object() {
            return Err(invalid());
        }
        self.run(|w| {
            w.source = frame;
            let name = serde_json::to_value(kind)?;
            w.record(name.as_str().ok_or_else(invalid)?, data)?;
            if w.paused {
                w.checkpoint()?;
            }
            Ok(())
        })
    }

    /// 变长平面块，所有平面长度必须相同。缺帧或非有限样本终止本次录音。
    pub fn push(&mut self, frame: u64, planes: Planes<'_>) -> io::Result<()> {
        if self.paused {
            return Err(invalid());
        }
        self.run(|w| {
            let n = planes[0][0].len();
            if frame != w.source {
                w.interrupt(Failure::Discontinuity, frame.saturating_sub(w.source))?;
                return Err(invalid());
            }
            if n == 0
                || frame.checked_add(n as u64).is_none()
                || planes
                    .iter()
                    .flatten()
                    .any(|p| p.len() != n || p.iter().any(|v| !v.is_finite()))
            {
                w.interrupt(Failure::InvalidPcm, 0)?;
                return Err(invalid());
            }
            let mut offset = 0;
            while offset < n {
                let room = (wav::limit(w.session.rate) - w.session.partial_frames()) as usize;
                let capacity = room.min(w.session.rate as usize);
                let count = (capacity - w.pending()).min(n - offset);
                for track in &w.session.tracks {
                    let buf = &mut w.buffers[track.tap];
                    let [left, right] = planes[track.tap];
                    for i in offset..offset + count {
                        buf.extend_from_slice(&left[i].to_le_bytes());
                        buf.extend_from_slice(&right[i].to_le_bytes());
                    }
                }
                offset += count;
                w.source += count as u64;
                if w.pending() == capacity {
                    w.commit()?;
                    if w.session.partial_frames() == wav::limit(w.session.rate) {
                        w.seal()?;
                    }
                }
            }
            Ok(())
        })
    }

    pub fn pause(&mut self, frame: u64) -> io::Result<()> {
        if self.paused || frame != self.source {
            return Err(invalid());
        }
        self.run(|w| {
            w.record("pause", &())?;
            w.flush_capture()?;
            w.commit()?;
            w.seal()?;
            w.original_end = None;
            w.paused = true;
            Ok(())
        })
    }

    pub fn resume(&mut self, frame: u64) -> io::Result<()> {
        if !self.paused || frame < self.source {
            return Err(invalid());
        }
        self.run(|w| {
            w.source = frame;
            w.record("resume", &())?;
            w.paused = false;
            w.checkpoint()
        })
    }

    /// missing 为从当前源帧开始已确认丢失的帧数，未知时传 0，不补零。
    pub fn abort(mut self, reason: Failure, missing: u64) -> io::Result<Session> {
        self.run(|w| w.interrupt(reason, missing))?;
        Ok(self.session)
    }

    fn interrupt(&mut self, reason: Failure, missing: u64) -> io::Result<()> {
        self.source.checked_add(missing).ok_or_else(invalid)?;
        self.failed = Some(reason);
        self.session.status = Status::Incomplete;
        self.session.failure = Some(reason);
        self.session.missing_frames = missing;
        self.record("abort", &reason)?;
        self.flush_capture()?;
        self.commit()
    }

    pub fn finish(mut self, frame: u64) -> io::Result<Session> {
        if frame < self.source || (!self.paused && frame != self.source) {
            let missing = frame.saturating_sub(self.source);
            return self.abort(Failure::Discontinuity, missing);
        }
        self.run(|w| {
            w.source = frame;
            w.record("stop", &())?;
            w.flush_capture()?;
            w.commit()?;
            w.seal()?;
            if w.session.frames == 0
                || w.session
                    .source
                    .as_ref()
                    .is_some_and(|s| s.frame_count == 0)
            {
                w.session.status = Status::Incomplete;
                w.session.failure = Some(Failure::IncompleteSession);
            } else {
                w.session.status = Status::Complete;
                w.session.verify(&w.dir)?;
            }
            w.checkpoint()
        })?;
        Ok(self.session)
    }

    fn checkpoint(&mut self) -> io::Result<()> {
        self.session.source_end = self.source;
        self.session.events = self.events.sync()?;
        self.session.markers = self.markers.sync()?;
        publish(&self.dir, &mut self.session)
    }

    fn commit(&mut self) -> io::Result<()> {
        let n = self.pending() as u32;
        if n != 0 {
            let session = &mut self.session;
            for track in &mut session.tracks {
                let pcm = &self.buffers[track.tap];
                if session.frames == 0 {
                    track.start_frame = self.source - u64::from(n);
                }
                let mut part = Segment::new(
                    track.journal.len(),
                    self.source - u64::from(n),
                    session.frames,
                    n,
                );
                let path = track.part_path(&self.dir, part.index);
                part.sha256 = wav::write(&path, session.rate, n, |out| out.write_all(pcm))?;
                track.journal.push(part);
                track.frame_count += u64::from(n);
            }
            session.frames += u64::from(n);
            for buf in &mut self.buffers {
                buf.clear();
            }
        }
        self.checkpoint()
    }

    fn seal(&mut self) -> io::Result<()> {
        // 各轨校验互不依赖。整分钟合卷时并行读取秒段，全部成功才发布索引，短暂停不建线程。
        let mut obsolete = Vec::new();
        if self.session.partial_frames() == wav::limit(self.session.rate) {
            let dir = &self.dir;
            std::thread::scope(|scope| -> io::Result<()> {
                let mut jobs = Vec::with_capacity(self.session.tracks.len());
                for track in &mut self.session.tracks {
                    jobs.push(std::thread::Builder::new().spawn_scoped(scope, move || {
                        let mut retired = Vec::with_capacity(track.journal.len());
                        capture::seal(dir, track, &mut retired)?;
                        Ok::<_, io::Error>(retired)
                    })?);
                }
                for job in jobs {
                    obsolete.extend(
                        job.join()
                            .map_err(|_| io::Error::other("分轨封段线程异常"))??,
                    );
                }
                Ok(())
            })?;
        } else {
            for track in &mut self.session.tracks {
                capture::seal(&self.dir, track, &mut obsolete)?;
            }
        }
        self.retire(obsolete)
    }
}
