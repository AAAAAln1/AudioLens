use super::{
    damaged, fs, invalid, io, wav, Config, Digest, Failure, File, Path, PathBuf, Sha256, Write,
    TRACKS,
};
use serde::{Deserialize, Serialize};
use std::io::Read;

mod decimal {
    use serde::{Deserialize, Deserializer, Serializer};

    pub fn serialize<S: Serializer>(frame: &u64, s: S) -> Result<S::Ok, S::Error> {
        s.collect_str(frame)
    }

    pub fn deserialize<'de, D: Deserializer<'de>>(d: D) -> Result<u64, D::Error> {
        let text = String::deserialize(d)?;
        let n = text.parse::<u64>().map_err(serde::de::Error::custom)?;
        if text != n.to_string() {
            return Err(serde::de::Error::custom("无效帧号"));
        }
        Ok(n)
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Status {
    Open,
    Incomplete,
    Complete,
}

#[derive(Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Segment {
    pub index: usize,
    #[serde(with = "decimal")]
    pub frame: u64,
    #[serde(with = "decimal")]
    pub session_frame: u64,
    pub n: u32,
    pub bytes: u32,
    pub committed: bool,
    pub sha256: String,
}

impl Segment {
    pub(super) fn new(index: usize, frame: u64, session_frame: u64, n: u32) -> Self {
        Self {
            index,
            frame,
            session_frame,
            n,
            bytes: 44 + 8 * n,
            committed: true,
            sha256: String::new(),
        }
    }
}

#[derive(Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Track {
    pub id: String,
    pub tap: usize,
    pub channel_map: [String; 2],
    pub sample_rate: u32,
    pub epoch: u32,
    pub latency_frames: u32,
    #[serde(with = "decimal")]
    pub start_frame: u64,
    #[serde(with = "decimal")]
    pub frame_count: u64,
    pub segments: Vec<Segment>,
    pub journal: Vec<Segment>,
}

impl Track {
    pub fn segment_path(&self, dir: &Path, index: usize) -> PathBuf {
        dir.join("tracks")
            .join(&self.id)
            .join(format!("{index:08}.wav"))
    }

    pub fn part_path(&self, dir: &Path, index: usize) -> PathBuf {
        self.segment_path(dir, self.segments.len())
            .with_extension(format!("wav.{index}.part"))
    }

    pub fn chunks(&self) -> impl Iterator<Item = &Segment> {
        self.segments.iter().chain(&self.journal)
    }
}

#[derive(Debug, Default, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct LogInfo {
    pub bytes: u64,
    pub sha256: String,
}

pub(super) struct Log {
    file: File,
    digest: Sha256,
    bytes: u64,
    dirty: bool,
}

impl Log {
    pub fn create(dir: &Path, name: &str) -> io::Result<Self> {
        Ok(Self {
            file: File::create_new(dir.join(name))?,
            digest: Sha256::new(),
            bytes: 0,
            dirty: true,
        })
    }

    pub fn append(
        &mut self,
        source: u64,
        frame: u64,
        kind: &str,
        data: &impl Serialize,
    ) -> io::Result<()> {
        let mut bytes = serde_json::to_vec(&serde_json::json!({
            "frame": source.to_string(), "sessionFrame": frame.to_string(), "kind": kind, "data": data
        }))?;
        bytes.push(b'\n');
        self.file.write_all(&bytes)?;
        self.digest.update(&bytes);
        self.bytes += bytes.len() as u64;
        self.dirty = true;
        Ok(())
    }

    pub fn sync(&mut self) -> io::Result<LogInfo> {
        if self.dirty {
            self.file.sync_all()?;
            self.dirty = false;
        }
        Ok(LogInfo {
            bytes: self.bytes,
            sha256: format!("{:x}", self.digest.clone().finalize()),
        })
    }
}

impl LogInfo {
    fn verify(&self, path: &Path, closed: bool) -> io::Result<()> {
        let file = File::open(path)?;
        if closed && file.metadata()?.len() != self.bytes {
            return Err(damaged());
        }
        let mut digest = Sha256::new();
        if io::copy(&mut file.take(self.bytes), &mut digest)? != self.bytes
            || format!("{:x}", digest.finalize()) != self.sha256
        {
            return Err(damaged());
        }
        Ok(())
    }
}

const FORMAT: &str = "audiolens-native-pcm-v1";

#[derive(Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Session {
    pub format: String,
    pub replayable: bool,
    pub id: String,
    pub rate: u32,
    pub epoch: u32,
    pub status: Status,
    pub failure: Option<Failure>,
    #[serde(with = "decimal")]
    pub frames: u64,
    /// 最后提交的源帧终点。若有缺口，区间为 [source_end, source_end + missing_frames)。
    #[serde(with = "decimal")]
    pub source_end: u64,
    #[serde(with = "decimal")]
    pub missing_frames: u64,
    pub tracks: Vec<Track>,
    // 实际采集时钟独立于图时钟。老版数字六轨工程不含此字段，序列化字节保持不变。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub source: Option<Track>,
    pub events: LogInfo,
    pub markers: LogInfo,
    #[serde(default, skip_serializing_if = "String::is_empty")]
    index_sha256: String,
}

fn valid_id(id: &str) -> bool {
    id.strip_prefix("take-").is_some_and(|s| {
        (1..=64).contains(&s.len())
            && s.bytes()
                .all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f' | b'-'))
    })
}

impl Session {
    pub(super) fn new(id: &str, cfg: Config) -> io::Result<Self> {
        if !valid_id(id) || !matches!(cfg.rate, 44100 | 48000 | 96000) {
            return Err(invalid());
        }
        Ok(Self {
            format: FORMAT.into(),
            replayable: false,
            id: id.into(),
            rate: cfg.rate,
            epoch: cfg.epoch,
            status: Status::Open,
            failure: None,
            frames: 0,
            source_end: cfg.start_frame,
            missing_frames: 0,
            source: None,
            tracks: (0..6)
                .map(|tap| Track {
                    id: TRACKS[tap].into(),
                    tap,
                    channel_map: ["L".into(), "R".into()],
                    sample_rate: cfg.rate,
                    epoch: cfg.epoch,
                    latency_frames: cfg.latency_frames[tap],
                    start_frame: cfg.start_frame,
                    frame_count: 0,
                    segments: vec![],
                    journal: vec![],
                })
                .collect(),
            events: LogInfo::default(),
            markers: LogInfo::default(),
            index_sha256: String::new(),
        })
    }

    pub(super) fn capture(&mut self, rate: u32, channels: usize) -> io::Result<()> {
        if !matches!(rate, 44100 | 48000 | 96000) || !matches!(channels, 1 | 2) {
            return Err(invalid());
        }
        self.format = "audiolens-native-source-v1".into();
        let mut source = self.tracks.remove(0);
        source.sample_rate = rate;
        source.latency_frames = 0;
        if channels == 1 {
            source.channel_map = ["M".into(), "M".into()];
        }
        self.source = Some(source);
        self.tracks.drain(1..3);
        self.tracks[0].id = "aligned1".into();
        self.tracks[0].tap = 0;
        Ok(())
    }

    pub(super) fn partial_frames(&self) -> u32 {
        self.tracks[0].journal.iter().map(|part| part.n).sum()
    }

    fn checksums(&self) -> io::Result<Vec<u8>> {
        let list: Vec<_> = self
            .tracks
            .iter()
            .chain(&self.source)
            .map(|track| {
                serde_json::json!({
                    "id": track.id, "sha256": track.chunks().map(|s| &s.sha256).collect::<Vec<_>>()
                })
            })
            .collect();
        Ok(serde_json::to_vec(&list)?)
    }

    pub(super) fn verify(&self, dir: &Path) -> io::Result<()> {
        let closed = self.status == Status::Complete;
        let layout: &[(usize, &str)] = if self.source.is_some() {
            if self.format != "audiolens-native-source-v1" {
                return Err(damaged());
            }
            &[(0, "aligned1"), (4, "voice"), (5, "mix")]
        } else {
            if self.format != FORMAT {
                return Err(damaged());
            }
            &[
                (0, "raw1"),
                (1, "raw2"),
                (2, "raw3"),
                (3, "raw4"),
                (4, "voice"),
                (5, "mix"),
            ]
        };
        if self.tracks.len() != layout.len()
            || self.replayable
            || !valid_id(&self.id)
            || dir.file_name() != Some(self.id.as_ref())
            || !matches!(self.rate, 44100 | 48000 | 96000)
            || self.source_end.checked_add(self.missing_frames).is_none()
            || (closed && (self.frames == 0 || self.failure.is_some() || self.missing_frames != 0))
        {
            return Err(damaged());
        }
        self.events.verify(&dir.join("events.ndjson"), closed)?;
        self.markers.verify(&dir.join("markers.ndjson"), closed)?;
        let first = &self.tracks[0];
        for (i, track) in self.tracks.iter().chain(&self.source).enumerate() {
            let raw = i == layout.len();
            let (tap, name) = if raw { (0, "raw1") } else { layout[i] };
            if track.id != name
                || track.tap != tap
                || (track.channel_map != ["L", "R"] && !(raw && track.channel_map == ["M", "M"]))
                || !matches!(track.sample_rate, 44100 | 48000 | 96000)
                || track.epoch != self.epoch
                || (raw && (track.latency_frames != 0 || (closed && track.frame_count == 0)))
                || (!raw
                    && (track.sample_rate != self.rate
                        || track.frame_count != self.frames
                        || track.segments.len() != first.segments.len()
                        || track.journal.len() != first.journal.len()))
                || track.journal.len() > 60
                || (closed && !track.journal.is_empty())
            {
                return Err(damaged());
            }
            let mut total = 0u64;
            let mut end = track.start_frame;
            let reference = if raw { track } else { first };
            for (i, (s, reference)) in track.chunks().zip(reference.chunks()).enumerate() {
                let part = i >= track.segments.len();
                let index = if part { i - track.segments.len() } else { i };
                if s.index != index
                    || !s.committed
                    || s.n == 0
                    || s.n > wav::limit(track.sample_rate)
                    || (part && s.n > track.sample_rate)
                    || s.bytes != 44 + s.n * 8
                    || s.frame < end
                    || (i == 0 && s.frame != end)
                    || s.session_frame != total
                    || reference.frame != s.frame
                    || reference.n != s.n
                {
                    return Err(damaged());
                }
                end = s.frame.checked_add(u64::from(s.n)).ok_or_else(damaged)?;
                total = total.checked_add(u64::from(s.n)).ok_or_else(damaged)?;
                let path = if part {
                    track.part_path(dir, index)
                } else {
                    track.segment_path(dir, index)
                };
                wav::check(&path, track.sample_rate, s, &mut io::sink())?;
            }
            if total != track.frame_count || (!raw && end > self.source_end) {
                return Err(damaged());
            }
        }
        Ok(())
    }
}

fn replace(dir: &Path, name: &str, data: &[u8]) -> io::Result<()> {
    let tmp = dir.join(format!("{name}.tmp"));
    let mut file = File::create_new(&tmp)?;
    file.write_all(data)?;
    file.sync_all()?;
    drop(file);
    fs::rename(tmp, dir.join(name))?;
    if fs::read(dir.join(name))? != data {
        return Err(damaged());
    }
    Ok(())
}

/// 先发布恢复副本，再替换主索引。两者不一致时只承认已校验的不完整录音。
pub(super) fn publish(dir: &Path, session: &mut Session) -> io::Result<()> {
    let hash = Sha256::digest(serde_json::to_vec(&session)?);
    session.index_sha256 = format!("{hash:x}");
    let bytes = serde_json::to_vec(&session)?;
    session.index_sha256.clear();
    replace(dir, "checksums.json", &session.checksums()?)?;
    replace(dir, "recovery.json", &bytes)?;
    replace(dir, "session.json", &bytes)
}

pub(super) fn note_failure(dir: &Path, failure: Failure) -> io::Result<()> {
    replace(dir, "fault.json", &serde_json::to_vec(&failure)?)
}

fn read_index(path: &Path) -> io::Result<Session> {
    let bytes = fs::read(path)?;
    let mut session: Session = serde_json::from_slice(&bytes).map_err(|_| damaged())?;
    let expected = std::mem::take(&mut session.index_sha256);
    if expected != format!("{:x}", Sha256::digest(serde_json::to_vec(&session)?)) {
        return Err(damaged());
    }
    Ok(session)
}

/// 只读重开。日志仅消费索引给出的字节前缀，忽略断电遗留的尾部、临时文件和孤立段。
/// 调用时应已停止写入。原始 PCM 或已提交日志损坏返回错误，绝不修写源目录。
pub fn recover(dir: &Path) -> io::Result<Session> {
    let primary = dir.join("session.json");
    let backup = dir.join("recovery.json");
    let checked = |path: &Path| -> io::Result<Session> {
        let session = read_index(path)?;
        session.verify(dir)?;
        Ok(session)
    };
    let mut session = checked(&backup).or_else(|_| checked(&primary))?;
    let consistent = matches!((fs::read(primary), fs::read(backup)), (Ok(a), Ok(b)) if a == b)
        && fs::read(dir.join("checksums.json"))
            .is_ok_and(|v| session.checksums().is_ok_and(|c| c == v));
    let failure = match fs::read(dir.join("fault.json")) {
        Ok(bytes) => Some(serde_json::from_slice(&bytes).unwrap_or(Failure::IncompleteSession)),
        Err(e) if e.kind() == io::ErrorKind::NotFound => None,
        Err(e) => return Err(e),
    };
    if session.status == Status::Open || !consistent || failure.is_some() {
        session.status = Status::Incomplete;
        session
            .failure
            .get_or_insert(failure.unwrap_or(Failure::IncompleteSession));
    }
    Ok(session)
}
