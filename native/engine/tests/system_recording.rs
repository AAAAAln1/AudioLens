//! 仅注入内存 PCM，走真实系统声图、录音队列和后台写盘线程。
use audiolens_engine::{
    graph::Graph,
    lifecycle::Control,
    mixer::LATENCY_FRAMES,
    record_queue::{Action, Action::*, Clock, Deck},
    recorder::{recover, Status, Track},
    transaction::{Command, CommandArgs, Edit, TransactionReceipt},
};
use serde_json::{json, Value};
use std::{
    f64::consts::TAU,
    fs,
    path::{Path, PathBuf},
    thread,
    time::{Duration, Instant, SystemTime, UNIX_EPOCH},
};

const RATE: u32 = 48000;
const BLOCK: usize = 480;
const LEAD: usize = 64 + 16; // 一个驱动周期加插值器右半窗
const TAKE: &str = "take-08";
const SYSTEM: f64 = 600.;
const MIC: f64 = 1500.;

struct Temp(PathBuf);

impl Temp {
    fn new() -> Self {
        let nonce = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let path = std::env::temp_dir().join(format!("al-system-{}-{nonce}", std::process::id()));
        fs::create_dir(&path).unwrap();
        Self(path)
    }
}

impl Drop for Temp {
    fn drop(&mut self) {
        if let Err(e) = fs::remove_dir_all(&self.0) {
            assert!(thread::panicking(), "清理录音临时目录失败 {e}");
        }
    }
}

fn tone(i: usize, hz: f64) -> f32 {
    (TAU * hz * i as f64 / f64::from(RATE)).cos() as f32
}

fn system(i: usize) -> [f32; 2] {
    // 加入缓慢变化的幅度标记，整周期错位或重复写包也会改变样本。
    let x = (0.1 + 0.025 * tone(i, 7.)) * tone(i, SYSTEM);
    [x, -x]
}

fn clock(at: usize) -> Clock {
    Clock {
        device_frame: (1 << 35) + at as u64,
        time_100ns: (1 << 54) + at as u64 * 10_000_000 / u64::from(RATE),
        flags: 0,
    }
}

#[derive(Default)]
struct Input {
    sent: usize,
    control: Control,
    program: Vec<f32>,
}

impl Input {
    fn render(&mut self, graph: &mut Graph) {
        let at = self.program.len();
        let end = at + BLOCK + LEAD;
        let n = end - self.sent;
        let stereo: Vec<_> = (self.sent..end).flat_map(system).collect();
        let mic: Vec<_> = (self.sent..end).map(|i| 0.08 * tone(i, MIC)).collect();
        graph.packet(Some(&stereo), 2, n, clock(self.sent)).unwrap();
        graph.push_channel(1, Some(&mic), 1, n).unwrap();
        self.sent = end;
        let mut out = [f32::NAN; BLOCK * 2];
        graph.output(&mut out, 2, &self.control).unwrap();
        assert_eq!(graph.frame(), (at + BLOCK) as u64);
        for pair in out.chunks_exact(2) {
            assert!(pair[0].is_finite() && pair[1].is_finite());
            if at >= 2 * BLOCK {
                assert_eq!(pair[0], pair[1], "节目总线应只含单声道麦克风");
            }
            self.program.push(pair[0]);
        }
    }
}

fn wait(deck: &mut Deck, expected: Action, mut step: impl FnMut()) {
    let deadline = Instant::now() + Duration::from_secs(20);
    loop {
        if let Some(action) = deck.poll().unwrap() {
            assert_eq!(action, expected);
            return;
        }
        assert!(Instant::now() < deadline, "等待 {expected:?} 超时");
        step();
        thread::sleep(Duration::from_millis(1));
    }
}

// 让原声、处理后主通道、节目和录音总线可相互区分。
fn routing() -> Command {
    Command {
        version: 1,
        session_id: "system".into(),
        epoch: 5,
        base_revision: 0,
        request_id: "route-1".into(),
        operation: "applyTransaction".into(),
        args: CommandArgs {
            edits: [("input.gainDb", -6.), ("send0", 0.)]
                .into_iter()
                .map(|(param, value)| Edit {
                    channel_id: "main".into(),
                    param: param.into(),
                    value,
                })
                .collect(),
        },
    }
}

// 独立解析每一段浮点 WAV，避免用录音器自身的解码结果验证写盘。
fn read_track(dir: &Path, track: &Track, spans: &[(usize, usize)]) -> Vec<[f32; 2]> {
    assert_eq!(track.sample_rate, RATE);
    assert_eq!(track.start_frame, spans[0].0 as u64);
    assert_eq!(track.segments.len(), spans.len());
    assert!(track.journal.is_empty());
    let mut pcm = Vec::new();
    for (index, &(start, end)) in spans.iter().enumerate() {
        let seg = &track.segments[index];
        assert_eq!(seg.frame, start as u64);
        assert_eq!(seg.session_frame, pcm.len() as u64);
        assert_eq!(seg.n as usize, end - start);
        let bytes = fs::read(track.segment_path(dir, index)).unwrap();
        let word = |i: usize| u32::from_le_bytes(bytes[i..i + 4].try_into().unwrap());
        let short = |i: usize| u16::from_le_bytes(bytes[i..i + 2].try_into().unwrap());
        assert_eq!(bytes.len(), 44 + 8 * (end - start));
        assert_eq!(&bytes[..4], b"RIFF");
        assert_eq!(word(4) as usize + 8, bytes.len());
        assert_eq!(&bytes[8..16], b"WAVEfmt ");
        assert_eq!((word(16), short(20), short(22)), (16, 3, 2));
        assert_eq!((word(24), word(28)), (RATE, RATE * 8));
        assert_eq!((short(32), short(34)), (8, 32));
        assert_eq!(&bytes[36..40], b"data");
        assert_eq!(word(40) as usize + 44, bytes.len());
        for i in (44..bytes.len()).step_by(8) {
            let frame = [word(i), word(i + 4)].map(f32::from_bits);
            assert!(frame.iter().all(|x| x.is_finite()));
            pcm.push(frame);
        }
    }
    assert_eq!(track.frame_count, pcm.len() as u64);
    pcm
}

fn amplitude(pcm: &[[f32; 2]], hz: f64, sign: f64) -> f64 {
    let (mut re, mut im) = (0., 0.);
    for (i, &[l, r]) in pcm.iter().enumerate() {
        let x = (f64::from(l) + sign * f64::from(r)) * 0.5;
        let (sin, cos) = (TAU * hz * i as f64 / f64::from(RATE)).sin_cos();
        re += x * cos;
        im += x * sin;
    }
    2. * re.hypot(im) / pcm.len() as f64
}

fn verify_graph(dir: &Path, tracks: &[Track], spans: &[(usize, usize)], program: &[f32]) {
    assert_eq!(tracks.len(), 3);
    for (track, id) in tracks.iter().zip(["aligned1", "voice", "mix"]) {
        assert_eq!(track.id, id);
    }
    assert_eq!(tracks[2].latency_frames as usize, LATENCY_FRAMES);
    let aligned = read_track(dir, &tracks[0], spans);
    let voice = read_track(dir, &tracks[1], spans);
    let mix = read_track(dir, &tracks[2], spans);
    let gain = 10_f32.powf(-6. / 20.);
    let mut saved = 0;
    for &(start, end) in spans {
        let first = saved;
        for (offset, &mic_sample) in program[start..end].iter().enumerate() {
            let t = start + offset;
            let dry = system(t);
            assert_eq!(aligned[saved], dry, "aligned1 图帧 {t}");
            assert_eq!(voice[saved], dry.map(|x| x * gain), "voice 图帧 {t}");
            // 节目总线已含前瞻延迟。恢复首帧的系统声应取自连续图时间线。
            let expected = system(t - LATENCY_FRAMES).map(|x| x * gain + mic_sample);
            assert_eq!(mix[saved], expected, "mix 图帧 {t}");
            saved += 1;
        }
        // 直接从落盘左右声道的差、和提取系统声与麦克风，分别验证两段。
        let segment = &mix[first..saved];
        let music = amplitude(segment, SYSTEM, -1.);
        let mic = amplitude(segment, MIC, 1.);
        assert!((0.035..0.065).contains(&music), "系统声幅度 {music}");
        assert!((0.015..0.065).contains(&mic), "麦克风幅度 {mic}");
        assert!(amplitude(segment, SYSTEM, 1.) < 0.001);
        assert!(amplitude(segment, MIC, -1.) < 0.001);
    }
}

fn verify_log(dir: &Path, spans: &[(usize, usize)], raw: &[(usize, usize)]) {
    let log = fs::read_to_string(dir.join("events.ndjson")).unwrap();
    let mut packets = raw.iter().flat_map(|&(a, b)| (a..b).step_by(BLOCK));
    let mut mappings = spans.iter().flat_map(|&(a, b)| (a..b).step_by(BLOCK));
    let [(a, b), (c, d)] = spans else {
        panic!("应有两个录音区间")
    };
    let mut actions = [
        ("record", *a, 0),
        ("graph", *a, 0),
        ("pause", *b, b - a),
        ("resume", *c, b - a),
        ("stop", *d, b - a + d - c),
    ]
    .into_iter();
    let mut saved = 0;
    for line in log.lines() {
        let event: Value = serde_json::from_str(line).unwrap();
        let data = &event["data"];
        if event["kind"] == "clock" {
            if data["inputFrame"].is_string() {
                let at = packets.next().unwrap();
                let stamp = clock(at);
                assert_eq!(
                    data,
                    &json!({
                        "inputFrame":at.to_string(), "deviceFrame":stamp.device_frame.to_string(),
                        "time100ns":stamp.time_100ns.to_string(), "frames":BLOCK, "flags":0
                    })
                );
            } else {
                let at = mappings.next().unwrap();
                assert_eq!(event["frame"], at.to_string());
                assert_eq!(event["sessionFrame"], saved.to_string());
                assert_eq!(data["readFrame"], at.to_string());
                saved += BLOCK;
            }
        } else {
            let (kind, frame, offset) = actions.next().unwrap();
            assert_eq!(event["kind"], kind);
            assert_eq!(event["frame"], frame.to_string());
            assert_eq!(event["sessionFrame"], offset.to_string());
        }
    }
    assert_eq!(actions.len(), 0);
    assert_eq!((packets.next(), mappings.next()), (None, None));
}

#[test]
fn system_and_mic_record_separate_tracks_across_pause_and_resume() {
    let root = Temp::new();
    let mut graph = Graph::system_audio(RATE, (RATE, 64), Some((RATE, 64, 0.))).unwrap();
    let mut console = graph.connect("system", 5).unwrap();
    let mut deck = graph.recording(Some(2)).unwrap();
    let mut input = Input::default();
    assert!(matches!(
        console.submit(routing()),
        Ok(TransactionReceipt::Accepted(_))
    ));
    for _ in 0..3 {
        input.render(&mut graph);
    }
    assert_eq!(console.poll().unwrap().unwrap().applied_frame, "0");
    let initial = json!({"mode":"loopback", "microphoneInMix":true,
        "params":console.values(), "revision":console.revision()});
    deck.start(&root.0, TAKE, 5, initial).unwrap();
    let mut spans = Vec::new();
    let mut limits = Vec::new();
    let mut saved = 0;
    for (action, blocks) in [(StartRecording, 12), (ResumeRecording, 15)] {
        if action == ResumeRecording {
            deck.request(action).unwrap();
        }
        let requested = input.sent;
        wait(&mut deck, action, || input.render(&mut graph));
        let start = graph.frame() as usize - BLOCK;
        assert_eq!(deck.meter().applied, start as u64);
        assert_eq!(deck.meter().frames, (saved + BLOCK) as u64);
        for _ in 1..blocks {
            input.render(&mut graph);
        }
        let end = start + blocks * BLOCK;
        spans.push((start, end));
        saved += blocks * BLOCK;
        let boundary = if action == StartRecording {
            PauseRecording
        } else {
            StopRecording
        };
        deck.request(boundary).unwrap();
        // 该回调先交付采集包再确认控制动作，原声仍保留最后这包。
        input.render(&mut graph);
        limits.push((requested, input.sent));
        wait(&mut deck, boundary, || {});
        assert_eq!(deck.meter().applied, end as u64);
        assert_eq!(deck.meter().frames, saved as u64);
        if boundary == PauseRecording {
            for _ in 0..5 {
                input.render(&mut graph);
                assert_eq!(deck.meter().frames, saved as u64);
            }
        }
    }
    let meter = deck.meter();
    assert_eq!(meter.start, spans[0].0 as u64);
    assert_eq!(meter.queued, 0);
    assert!((1..=meter.capacity).contains(&meter.peak));
    for port in graph.port_counters().iter().take(2) {
        assert_eq!(port.input_frames, input.sent as u64);
        assert_eq!(
            port.underflows + port.overflows + port.startup_frames + port.invalid_samples,
            0
        );
    }

    let dir = root.0.join(TAKE);
    let session = recover(&dir).unwrap();
    assert_eq!(session.status, Status::Complete);
    assert_eq!(session.failure, None);
    assert_eq!((session.rate, session.epoch), (RATE, 5));
    assert_eq!(session.source_end, spans[1].1 as u64);
    assert_eq!(session.frames, saved as u64);
    let raw = session.source.as_ref().unwrap();
    assert_eq!(raw.id, "raw1");
    assert_eq!(raw.channel_map, ["L", "R"]);
    assert_eq!(raw.segments.len(), 2);
    let mut raw_spans = Vec::new();
    for (i, (requested, end)) in limits.into_iter().enumerate() {
        let first = raw.segments[i].frame as usize;
        assert!((requested..spans[i].0).contains(&first));
        assert_eq!((first - LEAD) % BLOCK, 0);
        raw_spans.push((first, end));
    }
    let pcm = read_track(&dir, raw, &raw_spans);
    for (frame, t) in pcm.iter().zip(raw_spans.iter().flat_map(|&(a, b)| a..b)) {
        assert_eq!(
            frame.map(f32::to_bits),
            system(t).map(f32::to_bits),
            "raw1 输入帧 {t}"
        );
    }
    verify_graph(&dir, &session.tracks, &spans, &input.program);
    verify_log(&dir, &spans, &raw_spans);
}
