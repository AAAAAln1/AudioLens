use audiolens_engine::{
    graph::Graph,
    lifecycle::Control,
    mixer::{Bus, Tap, LATENCY_FRAMES},
    record_queue::{Action, Action::*, Clock, Deck},
    recorder::{recover, Failure, Status, Track, TRACKS},
    transaction::{Command, CommandArgs, Edit, TransactionReceipt},
    Fault,
};
use serde_json::{json, Value};
use std::{
    fs,
    path::{Path, PathBuf},
    sync::atomic::{AtomicUsize, Ordering},
    thread,
    time::{Duration, Instant, SystemTime, UNIX_EPOCH},
};

const TAKE: &str = "take-06";
const BLOCK: usize = 480;
const PACKET: usize = 441;

struct Temp(PathBuf);

impl Temp {
    fn new() -> Self {
        static NEXT: AtomicUsize = AtomicUsize::new(0);
        let nonce = NEXT.fetch_add(1, Ordering::Relaxed);
        let now = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let root =
            std::env::temp_dir().join(format!("al-rec-{}-{now}-{nonce}", std::process::id()));
        fs::create_dir(&root).unwrap();
        Self(root)
    }
}

impl Drop for Temp {
    fn drop(&mut self) {
        if let Err(e) = fs::remove_dir_all(&self.0) {
            assert!(thread::panicking(), "清理录音临时目录失败: {e}");
        }
    }
}

// poll 负责发布启动请求；音频边界由回调确认，不能用固定延时推断生效帧。
fn wait(deck: &mut Deck, mut step: impl FnMut()) -> Result<Action, Fault> {
    let deadline = Instant::now() + Duration::from_secs(15);
    loop {
        if let Some(action) = deck.poll()? {
            return Ok(action);
        }
        assert!(Instant::now() < deadline, "等待录制回执超时");
        step();
        thread::sleep(Duration::from_millis(1));
    }
}

fn render(g: &mut Graph, control: &Control) {
    let at = g.frame();
    let mut out = [f32::NAN; BLOCK * 2];
    g.output(&mut out, 2, control).unwrap();
    assert_eq!(g.frame(), at + BLOCK as u64);
    assert!(out.iter().all(|x| x.is_finite()));
    if control.muted() {
        assert!(out.iter().all(|&x| x == 0.));
    }
}

fn stop(g: &mut Graph, control: &Control, deck: &mut Deck) -> u64 {
    let at = g.frame();
    let frames = deck.meter().frames;
    deck.request(StopRecording).unwrap();
    assert_eq!(deck.request(StopRecording), Err(Fault::RevisionConflict));
    assert_eq!(deck.poll(), Ok(None));
    render(g, control);
    assert_eq!(wait(deck, || {}), Ok(StopRecording));
    let meter = deck.meter();
    assert_eq!((meter.applied, meter.frames, meter.queued), (at, frames, 0));
    assert!((1..=meter.capacity).contains(&meter.peak));
    assert_eq!(deck.poll(), Ok(None));
    at
}

// 不调用录音器的 WAV 读取逻辑，独立检查 IEEE float 双声道头和每个样本的原始位。
fn check_track(dir: &Path, track: &Track, rate: u32, spans: &[(u64, usize)], pcm: &[f32]) {
    assert_eq!(track.sample_rate, rate);
    assert_eq!(track.start_frame, spans[0].0);
    assert_eq!(track.segments.len(), spans.len());
    assert!(track.journal.is_empty());
    let mut offset = 0;
    for (index, &(start, n)) in spans.iter().enumerate() {
        let segment = &track.segments[index];
        assert_eq!(segment.frame, start);
        assert_eq!(segment.session_frame, offset as u64);
        assert_eq!(segment.n as usize, n);
        let bytes = fs::read(track.segment_path(dir, index)).unwrap();
        let word = |i: usize| u32::from_le_bytes(bytes[i..i + 4].try_into().unwrap());
        let short = |i: usize| u16::from_le_bytes(bytes[i..i + 2].try_into().unwrap());
        assert_eq!(&bytes[..4], b"RIFF");
        assert_eq!(word(4) as usize + 8, bytes.len());
        assert_eq!(&bytes[8..16], b"WAVEfmt ");
        assert_eq!((word(16), short(20), short(22)), (16, 3, 2));
        assert_eq!((word(24), word(28)), (rate, rate * 8));
        assert_eq!((short(32), short(34)), (8, 32));
        assert_eq!(&bytes[36..40], b"data");
        assert_eq!(word(40) as usize, n * 8);
        assert_eq!(bytes.len(), 44 + n * 8);
        for i in 0..2 * n {
            let expected = pcm[offset * 2 + i];
            assert!(expected.is_finite());
            assert_eq!(
                word(44 + i * 4),
                expected.to_bits(),
                "{} segment {index} sample {i}",
                track.id
            );
        }
        offset += n;
    }
    assert_eq!(pcm.len(), offset * 2);
    assert_eq!(track.frame_count, offset as u64);
}

fn event(kind: &str, frame: u64, saved: usize, data: Value) -> Value {
    json!({"kind":kind,"frame":frame.to_string(),"sessionFrame":saved.to_string(),"data":data})
}

#[derive(Default)]
struct Reference {
    source: Vec<f32>,
    clocks: Vec<Value>,
    taps: [Vec<f32>; 3],
    events: Vec<Value>,
}

impl Reference {
    fn frames(&self) -> usize {
        self.taps[0].len() / 2
    }

    fn mark(&mut self, kind: &str, at: u64, data: Value) {
        self.events.push(event(kind, at, self.frames(), data));
    }

    // 采集回调在渲染前到达，因此暂停/停止边界前的最后一包仍属于原声轨。
    fn packet(&mut self, g: &mut Graph, channels: usize) {
        let at = g.counters().input_frames;
        let clock = Clock {
            device_frame: (1u64 << 35) + 37 + at,
            time_100ns: (1u64 << 54) + 13 + at * 10_000_000 / 44100,
            flags: 0,
        };
        let mut pcm = Vec::with_capacity(PACKET * channels);
        for i in at..at + PACKET as u64 {
            let l = (1 + i % 997) as f32 / 4096.;
            let r = if channels == 1 {
                l
            } else {
                -((1 + i % 521) as f32) / 2048.
            };
            pcm.extend_from_slice(&[l, r][..channels]);
            self.source.extend_from_slice(&[l, r]);
        }
        g.packet(Some(&pcm), channels, PACKET, clock).unwrap();
        self.clocks.push(json!({
            "inputFrame":at.to_string(),"deviceFrame":clock.device_frame.to_string(),
            "time100ns":clock.time_100ns.to_string(),"frames":PACKET,"flags":clock.flags
        }));
    }

    fn block(&mut self, g: &Graph, depth: usize) {
        let counters = g.counters();
        let at = g.frame() - BLOCK as u64;
        self.mark(
            "clock",
            at,
            json!({"depth":depth,"ppm":counters.ppm,
            "readFrame":(counters.input_frames-depth as u64).to_string()}),
        );
        let mixer = g.mixer().unwrap();
        let planes = [
            mixer.tap(0, Tap::Input).unwrap(),
            mixer.tap(0, Tap::Processed).unwrap(),
            mixer.output(Bus::Record),
        ];
        for (dst, [left, right]) in self.taps.iter_mut().zip(planes) {
            assert_eq!((left.len(), right.len()), (BLOCK, BLOCK));
            for (&l, &r) in left.iter().zip(right) {
                dst.extend_from_slice(&[l, r]);
            }
        }
    }

    fn check_events(&self, dir: &Path, clocks: &[Value]) {
        let log = fs::read_to_string(dir.join("events.ndjson")).unwrap();
        let mut packets = clocks.iter();
        let mut events = self.events.iter();
        for line in log.lines() {
            let actual: Value = serde_json::from_str(line).unwrap();
            if actual["kind"] == "clock" && actual["data"]["inputFrame"].is_string() {
                assert_eq!(&actual["data"], packets.next().unwrap());
                continue;
            }
            let expected = events.next().unwrap();
            // 两边经过相同的十进制解析，避免 JSON 浮点解析末位差异。
            let decoded: Value = serde_json::from_str(&expected.to_string()).unwrap();
            assert_eq!(actual, decoded);
        }
        assert_eq!((packets.len(), events.len()), (0, 0));
    }
}

fn automation() -> Command {
    Command {
        version: 1,
        session_id: "session".into(),
        epoch: 5,
        base_revision: 0,
        request_id: "mix-1".into(),
        operation: "applyTransaction".into(),
        args: CommandArgs {
            edits: [("input.gainDb", -6.), ("send2", 50.)]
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

fn capture(channels: usize) {
    let root = Temp::new();
    let dir = root.0.join(TAKE);
    let mut g = Graph::mixed(48000, [Some((44100, 441)), None, None, None]).unwrap();
    let mut console = g.connect("session", 5).unwrap();
    assert!(matches!(g.recording(None), Err(Fault::Unsupported)));
    let mut deck = g.recording(Some(channels)).unwrap();
    let control = Control::default();
    let mut expected = Reference::default();
    let initial = json!({"initial":console.values(),"revision":console.revision()});
    // 预充水位并实际推进图，不能把预录或暂停期间的 PCM 混进原声文件。
    for _ in 0..3 {
        expected.packet(&mut g, channels);
    }
    render(&mut g, &control);
    deck.start(&root.0, TAKE, 5, initial.clone()).unwrap();
    let mut graph_spans = vec![];
    let mut limits = vec![];
    for (pass, action) in [StartRecording, ResumeRecording].into_iter().enumerate() {
        if pass == 1 {
            deck.request(action).unwrap();
        }
        let requested = g.counters().input_frames;
        let mut depth = 0;
        let before = expected.frames();
        let ack = wait(&mut deck, || {
            expected.packet(&mut g, channels);
            depth = g.depth();
            render(&mut g, &control);
        })
        .unwrap();
        assert_eq!(ack, action);
        let origin = g.frame() - BLOCK as u64;
        assert!(origin > 0);
        assert_eq!(deck.meter().applied, origin);
        assert_eq!(deck.meter().frames as usize, before + BLOCK);
        if pass == 0 {
            assert_eq!(deck.meter().start, origin);
            expected.mark("record", origin, Value::Null);
            expected.mark("graph", origin, initial.clone());
        } else {
            expected.mark("resume", origin, Value::Null);
        }
        expected.block(&g, depth);
        let read = g.counters().input_frames - depth as u64;
        for i in 1..=5 {
            expected.packet(&mut g, channels);
            let at = g.frame();
            let apply = pass == 0 && i == 1;
            if apply {
                assert!(matches!(
                    console.submit(automation()),
                    Ok(TransactionReceipt::Accepted(_))
                ));
                assert!(console.poll().unwrap().is_none());
            }
            if pass == 1 && i == 4 {
                control.emergency();
                expected.mark("emergency", at, json!({"active":true}));
            }
            depth = g.depth();
            render(&mut g, &control);
            if apply {
                let receipt = console.poll().unwrap().unwrap();
                assert_eq!(receipt.applied_frame, at.to_string());
                assert_eq!(receipt.revision, 1);
                deck.patch(&receipt);
                expected.mark(
                    "patch",
                    at,
                    json!({"revision":1,"effectiveValues":receipt.effective_values}),
                );
                assert_eq!(
                    console.submit(automation()),
                    Ok(TransactionReceipt::Applied(receipt))
                );
            }
            expected.block(&g, depth);
            assert_eq!(deck.meter().frames as usize, expected.frames());
        }
        graph_spans.push((origin, 6 * BLOCK));
        expected.packet(&mut g, channels);
        limits.push((requested, read, g.counters().input_frames));
        if pass == 0 {
            let pause = g.frame();
            deck.request(PauseRecording).unwrap();
            assert_eq!(deck.request(StopRecording), Err(Fault::RevisionConflict));
            render(&mut g, &control);
            assert_eq!(deck.poll(), Ok(Some(PauseRecording)));
            assert_eq!(deck.meter().applied, pause);
            expected.mark("pause", pause, Value::Null);
            assert_eq!(deck.request(PauseRecording), Err(Fault::RevisionConflict));
            for _ in 0..3 {
                expected.packet(&mut g, channels);
                render(&mut g, &control);
                assert_eq!(deck.meter().frames as usize, expected.frames());
            }
        }
    }
    let end = stop(&mut g, &control, &mut deck);
    expected.mark("stop", end, Value::Null);
    let counters = g.counters();
    assert_eq!(
        counters.underflows
            + counters.overflows
            + counters.startup_frames
            + counters.invalid_samples,
        0
    );
    let session = recover(&dir).unwrap();
    assert_eq!(session.status, Status::Complete);
    assert_eq!(
        (session.rate, session.epoch, session.source_end),
        (48000, 5, end)
    );
    assert_eq!(session.frames as usize, 12 * BLOCK);
    assert!(end - deck.meter().start > session.frames);
    let raw = session.source.as_ref().unwrap();
    assert_eq!(raw.id, "raw1");
    assert_eq!(
        raw.channel_map,
        if channels == 1 {
            ["M", "M"]
        } else {
            ["L", "R"]
        }
    );
    // 保留审批后的预卷；按采集帧号切片，不用图起点或图帧数反推原声。
    assert_eq!(raw.segments.len(), 2);
    let mut samples = vec![];
    let mut clocks = vec![];
    let mut raw_spans = vec![];
    for (segment, (requested, read, end)) in raw.segments.iter().zip(limits) {
        assert!((requested..read).contains(&segment.frame));
        let start = segment.frame as usize;
        let end = end as usize;
        assert_eq!(start % PACKET, 0);
        samples.extend_from_slice(&expected.source[2 * start..2 * end]);
        clocks.extend_from_slice(&expected.clocks[start / PACKET..end / PACKET]);
        raw_spans.push((segment.frame, end - start));
    }
    check_track(&dir, raw, 44100, &raw_spans, &samples);
    assert_eq!(session.tracks.len(), 3);
    for (i, id) in ["aligned1", "voice", "mix"].into_iter().enumerate() {
        let track = &session.tracks[i];
        assert_eq!(track.id, id);
        let pcm = &expected.taps[i];
        assert!(pcm[..BLOCK * 2].iter().any(|x| x.abs() > 0.01));
        check_track(&dir, track, 48000, &graph_spans, pcm);
    }
    assert_eq!(session.tracks[2].latency_frames as usize, LATENCY_FRAMES);
    let [aligned, voice, mix] = &expected.taps;
    assert!(aligned.iter().zip(voice).any(|(a, v)| (a - v).abs() > 0.01));
    assert!(mix[..20 * BLOCK]
        .iter()
        .zip(voice)
        .any(|(m, v)| (m - v).abs() > 0.01));
    assert!(mix[20 * BLOCK..].iter().all(|&x| x == 0.));
    expected.check_events(&dir, &clocks);
}

#[test]
fn mono_source_preserves_unattenuated_samples_and_device_clock() {
    capture(1);
}

#[test]
fn stereo_source_preserves_both_channels_across_pause_and_automation() {
    capture(2);
}

#[test]
fn silence_deck_rejects_overlaps_and_reuses_ring_only_after_stop() {
    let root = Temp::new();
    let mut g = Graph::silence_mixer(48000).unwrap();
    let mut deck = g.recording(None).unwrap();
    assert!(matches!(g.recording(None), Err(Fault::DeviceBusy)));
    let control = Control::default();
    render(&mut g, &control);
    for id in [TAKE, "take-07"] {
        assert_eq!(deck.request(StopRecording), Err(Fault::RevisionConflict));
        let initial = json!({"initial":{}});
        deck.start(&root.0, id, 5, initial.clone()).unwrap();
        assert_eq!(deck.start(&root.0, id, 5, initial), Err(Fault::DeviceBusy));
        assert_eq!(deck.request(PauseRecording), Err(Fault::RevisionConflict));
        assert_eq!(
            wait(&mut deck, || render(&mut g, &control)),
            Ok(StartRecording)
        );
        assert_eq!(deck.request(ResumeRecording), Err(Fault::RevisionConflict));
        let start = g.frame() - BLOCK as u64;
        assert_eq!(deck.meter().start, start);
        g.output(&mut [1.; 2113], 1, &control).unwrap();
        let end = stop(&mut g, &control, &mut deck);
        let n = BLOCK + 2113;
        assert_eq!(end - start, n as u64);
        let dir = root.0.join(id);
        let session = recover(&dir).unwrap();
        assert_eq!(session.status, Status::Complete);
        assert!(session.source.is_none());
        assert_eq!(session.tracks.len(), TRACKS.len());
        for (track, name) in session.tracks.iter().zip(TRACKS) {
            assert_eq!(track.id, name);
            check_track(&dir, track, 48000, &[(start, n)], &vec![0.; 2 * n]);
        }
    }
}

#[test]
fn writer_start_failure_never_acknowledges_recording() {
    let root = Temp::new();
    let dir = root.0.join(TAKE);
    fs::create_dir(&dir).unwrap();
    let mut g = Graph::silence_mixer(48000).unwrap();
    let mut deck = g.recording(None).unwrap();
    deck.start(&root.0, TAKE, 5, json!({"initial":{}})).unwrap();
    assert_eq!(
        wait(&mut deck, || render(&mut g, &Control::default())),
        Err(Fault::IncompleteSession)
    );
    assert_eq!(deck.meter().frames, 0);
    assert_eq!(fs::read_dir(dir).unwrap().count(), 0);
}

#[test]
fn cancelled_shutdown_recovers_only_submitted_frames() {
    let root = Temp::new();
    let mut g = Graph::silence_mixer(48000).unwrap();
    let mut deck = g.recording(None).unwrap();
    deck.start(&root.0, TAKE, 5, json!({"initial":{}})).unwrap();
    assert_eq!(
        wait(&mut deck, || render(&mut g, &Control::default())),
        Ok(StartRecording)
    );
    g.finish_recording(false);
    assert_eq!(wait(&mut deck, || {}), Err(Fault::IncompleteSession));
    let session = recover(&root.0.join(TAKE)).unwrap();
    assert_eq!(session.status, Status::Incomplete);
    assert_eq!(session.failure, Some(Failure::Cancelled));
    assert_eq!(
        (session.frames, session.source_end),
        (BLOCK as u64, g.frame())
    );
}
