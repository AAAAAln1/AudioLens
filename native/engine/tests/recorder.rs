use audiolens_engine::recorder::{recover, Config, Event, Failure, Status, Writer, TRACKS};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::fs;
use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::atomic::{AtomicUsize, Ordering};

const RATE: usize = 44100;
const ID: &str = "take-a1";
static NEXT: AtomicUsize = AtomicUsize::new(0);

struct Temp(PathBuf);

impl Temp {
    fn new() -> Self {
        let path = std::env::temp_dir().join(format!(
            "al-recorder-{}-{}",
            std::process::id(),
            NEXT.fetch_add(1, Ordering::Relaxed)
        ));
        fs::create_dir(&path).unwrap();
        Self(path)
    }

    fn dir(&self) -> PathBuf {
        self.0.join(ID)
    }

    fn start(&self, frame: u64) -> Writer {
        Writer::create(&self.0, ID, config(frame)).unwrap()
    }
}

impl Drop for Temp {
    fn drop(&mut self) {
        fs::remove_dir_all(&self.0).unwrap();
    }
}

fn config(start_frame: u64) -> Config {
    Config {
        rate: RATE as u32,
        start_frame,
        epoch: 7,
        latency_frames: [0, 0, 0, 0, 32, 64],
    }
}

fn read(path: impl AsRef<Path>) -> Value {
    serde_json::from_slice(&fs::read(path).unwrap()).unwrap()
}

fn lines(path: impl AsRef<Path>) -> Vec<Value> {
    fs::read_to_string(path)
        .unwrap()
        .lines()
        .map(|s| serde_json::from_str(s).unwrap())
        .collect()
}

fn push(w: &mut Writer, n: usize) {
    let block = vec![0.125; n];
    w.push(w.position().0, [[&block, &block]; 6]).unwrap();
}

// 独立解析固定 44 字节头，不调用录音模块的 WAV 生成和校验逻辑。
fn check_wav(path: &Path, rate: u32, n: usize, sha: &str) -> Vec<u8> {
    let bytes = fs::read(path).unwrap();
    let word = |i: usize| u32::from_le_bytes(bytes[i..i + 4].try_into().unwrap());
    assert_eq!(bytes.len(), 44 + n * 8);
    assert_eq!(&bytes[..4], b"RIFF");
    assert_eq!(word(4) as usize, bytes.len() - 8);
    assert_eq!(&bytes[8..16], b"WAVEfmt ");
    assert_eq!(word(16), 16);
    assert_eq!(word(20), 0x0002_0003);
    assert_eq!(word(24), rate);
    assert_eq!(word(28), rate * 8);
    assert_eq!(word(32), 0x0020_0008);
    assert_eq!(&bytes[36..40], b"data");
    assert_eq!(word(40) as usize, n * 8);
    assert_eq!(format!("{:x}", Sha256::digest(&bytes)), sha);
    bytes
}

#[test]
fn six_tracks_round_trip_bits_pauses_and_decimal_clocks() {
    let tmp = Temp::new();
    let start = (1u64 << 53) - 2;
    let mut w = tmp.start(start);
    let data: [[f32; 5]; 12] =
        std::array::from_fn(|i| [i as f32 + 0.5, -0.0, -1.2, f32::from_bits(1), 0.25]);
    let planes = std::array::from_fn(|i| [&data[2 * i][..], &data[2 * i + 1][..]]);
    w.push(start, planes).unwrap();
    w.event(start + 5, Event::Patch, &json!({"gain": 2}))
        .unwrap();
    w.pause(start + 5).unwrap();
    assert!(w.push(start + 5, planes).is_err());
    assert!(w.resume(start + 4).is_err());
    w.resume(start + 99).unwrap();
    w.event(start + 99, Event::Marker, &json!({"name":"继续"}))
        .unwrap();
    w.push(start + 99, planes).unwrap();
    assert_eq!(w.position(), (start + 104, 10));
    assert_eq!(w.finish(start + 104).unwrap().status, Status::Complete);
    let dir = tmp.dir();
    let meta = read(dir.join("session.json"));
    assert_eq!(meta["frames"], "10");
    assert_eq!(meta["replayable"], false);
    assert!(meta.get("dspHash").is_none());
    let events = lines(dir.join("events.ndjson"));
    assert_eq!(
        events
            .iter()
            .map(|e| e["kind"].as_str().unwrap())
            .collect::<Vec<_>>(),
        ["record", "patch", "pause", "resume", "stop"]
    );
    assert_eq!(events[2]["frame"], (start + 5).to_string());
    assert_eq!(events[2]["sessionFrame"], events[3]["sessionFrame"]);
    assert_eq!(events[3]["frame"], (start + 99).to_string());
    assert_eq!(lines(dir.join("markers.ndjson"))[0]["sessionFrame"], "5");
    let hashes = read(dir.join("checksums.json"));
    for (tap, name) in TRACKS.iter().enumerate() {
        let track = &meta["tracks"][tap];
        assert_eq!(track["id"], *name);
        assert_eq!(track["latencyFrames"], config(start).latency_frames[tap]);
        assert_eq!(track["frameCount"], "10");
        for (i, source) in [start, start + 99].into_iter().enumerate() {
            let s = &track["segments"][i];
            assert_eq!(s["sessionFrame"], (i * 5).to_string());
            assert_eq!(s["frame"], source.to_string());
            assert_eq!(s["committed"], true);
            assert_eq!(s["sha256"], hashes[tap]["sha256"][i]);
            let path = dir.join(format!("tracks/{name}/{i:08}.wav"));
            let bytes = check_wav(&path, RATE as u32, 5, s["sha256"].as_str().unwrap());
            for (j, sample) in bytes[44..].chunks_exact(4).enumerate() {
                assert_eq!(sample, data[2 * tap + j % 2][j / 2].to_le_bytes());
            }
        }
    }
    assert_eq!(recover(&dir).unwrap().status, Status::Complete);
}

#[test]
fn crosses_minute_and_second_in_variable_blocks() {
    let tmp = Temp::new();
    let mut w = tmp.start(0);
    push(&mut w, 127);
    for i in 0..60 {
        push(&mut w, RATE);
        let meta = read(tmp.dir().join("session.json"));
        assert_eq!(meta["frames"], ((i + 1) * RATE).to_string());
    }
    w.finish((60 * RATE + 127) as u64).unwrap();
    let s = recover(&tmp.dir()).unwrap();
    for track in &s.tracks {
        assert_eq!(track.segments.len(), 2);
        assert!(track.journal.is_empty());
        for (i, n) in [60 * RATE, 127].into_iter().enumerate() {
            let path = track.segment_path(&tmp.dir(), i);
            let data = check_wav(&path, RATE as u32, n, &track.segments[i].sha256);
            assert!(data[44..]
                .chunks_exact(4)
                .all(|b| b == 0.125f32.to_le_bytes()));
        }
        assert_eq!(track.segments[1].session_frame, (RATE * 60) as u64);
    }
}

#[test]
fn process_exit_keeps_common_prefix_and_ignores_uncommitted_log_tail() {
    const CHILD: &str = "AUDIOLENS_RECORDER_TEST_CHILD_DIR";
    if let Some(root) = std::env::var_os(CHILD) {
        let mut w = Writer::create(Path::new(&root), ID, config(17)).unwrap();
        push(&mut w, RATE * 3 - 1);
        w.event(w.position().0, Event::Clock, &json!({"ppm":5}))
            .unwrap();
        std::process::exit(71);
    }
    let tmp = Temp::new();
    let status = Command::new(std::env::current_exe().unwrap())
        .args([
            "--exact",
            "process_exit_keeps_common_prefix_and_ignores_uncommitted_log_tail",
        ])
        .env(CHILD, &tmp.0)
        .status()
        .unwrap();
    assert_eq!(status.code(), Some(71));
    let s = recover(&tmp.dir()).unwrap();
    assert_eq!(s.status, Status::Incomplete);
    assert_eq!(s.frames, (2 * RATE) as u64);
    assert!(s.events.bytes < fs::metadata(tmp.dir().join("events.ndjson")).unwrap().len());
    for track in &s.tracks {
        assert_eq!(track.journal.len(), 2);
        check_wav(
            &track.part_path(&tmp.dir(), 1),
            RATE as u32,
            RATE,
            &track.journal[1].sha256,
        );
    }
}

#[test]
fn partial_write_index_and_seal_failures_keep_synced_wavs() {
    for block in [
        "tracks/mix/00000000.wav.1.writing",
        "recovery.json.tmp",
        "session.json.tmp",
        "tracks/mix/00000000.writing",
    ] {
        let tmp = Temp::new();
        let mut w = tmp.start(0);
        push(&mut w, RATE);
        fs::create_dir(tmp.dir().join(block)).unwrap();
        if block.ends_with("00000000.writing") {
            assert!(w.finish(RATE as u64).is_err());
        } else {
            let v = vec![1.0; RATE];
            assert!(w.push(RATE as u64, [[&v, &v]; 6]).is_err());
            assert!(w.failure().is_some());
            assert!(w.push(w.position().0, [[&v, &v]; 6]).is_err());
            drop(w);
        }
        let s = recover(&tmp.dir()).unwrap();
        assert_eq!(s.status, Status::Incomplete);
        assert!(tmp.dir().join("fault.json").is_file());
        let expected = if block == "session.json.tmp" {
            2 * RATE
        } else {
            RATE
        };
        assert_eq!(s.frames, expected as u64);
        for track in &s.tracks {
            assert_eq!(track.frame_count, s.frames);
            assert_eq!(track.journal[0].frame, 0);
        }
    }
}

#[test]
fn damaged_index_falls_back_read_only_and_tampered_files_never_complete() {
    for file in [
        "session.json",
        "recovery.json",
        "checksums.json",
        "events.ndjson",
        "markers.ndjson",
        "tracks/voice/00000000.wav",
    ] {
        let tmp = Temp::new();
        let mut w = tmp.start(0);
        push(&mut w, 20);
        w.finish(20).unwrap();
        let path = tmp.dir().join(file);
        fs::write(&path, b"broken").unwrap();
        let result = recover(&tmp.dir());
        if file.ends_with(".json") {
            let s = result.unwrap();
            assert_eq!(s.status, Status::Incomplete);
            assert_eq!(s.frames, 20);
        } else {
            assert!(result.is_err());
        }
        assert_eq!(fs::read(path).unwrap(), b"broken");
    }
}

#[test]
fn gap_or_invalid_sample_stops_all_tracks_without_silence() {
    for gap in [0, 37] {
        let tmp = Temp::new();
        let mut w = tmp.start(123);
        push(&mut w, 20);
        assert!(w.push(143 + gap, [[&[f32::NAN], &[0.0]]; 6]).is_err());
        drop(w);
        let s = recover(&tmp.dir()).unwrap();
        assert_eq!(s.status, Status::Incomplete);
        assert_eq!(s.missing_frames, gap);
        assert_eq!(s.source_end, 143);
        assert_eq!(s.frames, 20);
        assert_eq!(
            s.failure,
            Some(if gap == 0 {
                Failure::InvalidPcm
            } else {
                Failure::Discontinuity
            })
        );
    }
}

#[test]
fn exclusive_directory_rates_abort_and_pause_cycles() {
    let tmp = Temp::new();
    assert!(Writer::create(&tmp.0, "take-../x", config(0)).is_err());
    for rate in [48000, 96000] {
        let id = format!("take-{rate}");
        let mut w = Writer::create(&tmp.0, &id, Config { rate, ..config(0) }).unwrap();
        assert!(Writer::create(&tmp.0, &id, config(0)).is_err());
        for i in 0..50 {
            push(&mut w, 2);
            w.pause(i * 5 + 2).unwrap();
            w.resume((i + 1) * 5).unwrap();
        }
        w.abort(Failure::WriteStall, 77).unwrap();
        let s = recover(&tmp.0.join(&id)).unwrap();
        assert_eq!(s.frames, 100);
        assert_eq!(s.missing_frames, 77);
        assert_eq!(s.failure, Some(Failure::WriteStall));
    }
}

#[test]
fn repeated_sessions_and_ordered_automation() {
    let tmp = Temp::new();
    for i in 0..100 {
        let id = format!("take-{i}");
        let mut w = Writer::create(&tmp.0, &id, config(0)).unwrap();
        let n = if i == 99 { 10000 } else { 1 };
        for frame in 0..n {
            w.event(frame, Event::Patch, &json!({"seq":frame})).unwrap();
            push(&mut w, 1);
        }
        w.finish(n).unwrap();
        let path = tmp.0.join(id);
        assert_eq!(recover(&path).unwrap().status, Status::Complete);
        let events = lines(path.join("events.ndjson"));
        assert_eq!(events.len(), n as usize + 2);
        for (seq, event) in events[1..events.len() - 1].iter().enumerate() {
            assert_eq!(event["frame"], seq.to_string());
            assert_eq!(event["data"]["seq"], seq);
        }
    }
}

#[test]
fn bit_flip_before_seal_keeps_journal_and_rejects_completion() {
    let tmp = Temp::new();
    let mut w = tmp.start(0);
    push(&mut w, RATE);
    let path = tmp.dir().join("tracks/mix/00000000.wav.0.part");
    let mut bytes = fs::read(&path).unwrap();
    bytes[44] ^= 1;
    fs::write(&path, &bytes).unwrap();
    assert!(w.finish(RATE as u64).is_err());
    assert!(recover(&tmp.dir()).is_err());
    assert_eq!(read(tmp.dir().join("session.json"))["status"], "open");
    assert_eq!(fs::read(&path).unwrap(), bytes);
    assert!(tmp.dir().join("tracks/raw1/00000000.wav.0.part").is_file());
}

#[test]
fn empty_and_cancelled_sessions_are_incomplete() {
    let tmp = Temp::new();
    let s = tmp.start(0).finish(0).unwrap();
    assert_eq!(s.status, Status::Incomplete);
    let mut w = Writer::create(&tmp.0, "take-b", config(0)).unwrap();
    push(&mut w, 13);
    w.abort(Failure::Cancelled, 0).unwrap();
    let s = recover(&tmp.0.join("take-b")).unwrap();
    assert_eq!(s.status, Status::Incomplete);
    assert_eq!(s.frames, 13);
    assert_eq!(s.failure, Some(Failure::Cancelled));
}
