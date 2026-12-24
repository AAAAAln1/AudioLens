//! 真实本地媒体经内存图录制，不创建采集或播放端点。
#![cfg(windows)]

use audiolens_engine::{
    graph::Graph,
    lifecycle::Control,
    media::{Action, Player},
    mixer::{Bus, LATENCY_FRAMES},
    record_queue::Action::{StartRecording, StopRecording},
    recorder::{recover, Status},
    transaction::{Command, CommandArgs, Edit, TransactionReceipt},
};
use audiolens_live::CAP;
use serde_json::{json, Value};
use std::{
    alloc::{GlobalAlloc, Layout, System},
    fs,
    hint::black_box,
    path::{Path, PathBuf},
    sync::atomic::{AtomicU32, AtomicUsize, Ordering::Relaxed},
    thread,
    time::{Duration, Instant, SystemTime, UNIX_EPOCH},
};
use windows::Win32::System::Threading::GetCurrentThreadId;

const TAKE: &str = "take-06";
const SPLIT: usize = CAP + 65;
const PAUSE: usize = 513;
const TIMEOUT: Duration = Duration::from_secs(20);

struct Counting;
#[global_allocator]
static ALLOCATOR: Counting = Counting;
static OWNER: AtomicU32 = AtomicU32::new(0);
static COUNTS: [AtomicUsize; 2] = [const { AtomicUsize::new(0) }; 2];

// 避免在分配器内初始化 TLS，也不计入解码和写盘线程的堆操作。
fn count(index: usize) {
    let owner = OWNER.load(Relaxed);
    if owner != 0 && owner == unsafe { GetCurrentThreadId() } {
        COUNTS[index].fetch_add(1, Relaxed);
    }
}

unsafe impl GlobalAlloc for Counting {
    unsafe fn alloc(&self, layout: Layout) -> *mut u8 {
        count(0);
        unsafe { System.alloc(layout) }
    }
    unsafe fn dealloc(&self, ptr: *mut u8, layout: Layout) {
        count(1);
        unsafe { System.dealloc(ptr, layout) }
    }
}

fn measure<T>(callback: impl FnOnce() -> T) -> (T, [usize; 2]) {
    let id = unsafe { GetCurrentThreadId() };
    assert_eq!(OWNER.swap(id, Relaxed), 0);
    let result = black_box(callback());
    assert_eq!(OWNER.swap(0, Relaxed), id);
    (result, COUNTS.each_ref().map(|n| n.swap(0, Relaxed)))
}

struct Temp(PathBuf);

impl Temp {
    fn new() -> Self {
        let nonce = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let dir = std::env::temp_dir().join(format!("al-media-{}-{nonce}", std::process::id()));
        fs::create_dir(&dir).unwrap();
        Self(dir)
    }
}

impl Drop for Temp {
    fn drop(&mut self) {
        if let Err(e) = fs::remove_dir_all(&self.0) {
            assert!(thread::panicking(), "清理录制目录失败 {e}");
        }
    }
}

// 夹具和录制段均为标准 44 字节头。直接读取小端样本，独立于引擎解码器和录音器。
fn wav(path: &Path, float: bool) -> Vec<[f32; 2]> {
    let bytes = fs::read(path).unwrap();
    let u16_at = |i: usize| u16::from_le_bytes(bytes[i..i + 2].try_into().unwrap());
    let u32_at = |i: usize| u32::from_le_bytes(bytes[i..i + 4].try_into().unwrap());
    let (format, stride) = if float { (3, 8u16) } else { (1, 4u16) };
    assert_eq!(&bytes[..4], b"RIFF");
    assert_eq!(u32_at(4) as usize + 8, bytes.len());
    assert_eq!(&bytes[8..16], b"WAVEfmt ");
    assert_eq!((u32_at(16), u16_at(20), u16_at(22)), (16, format, 2));
    assert_eq!((u32_at(24), u32_at(28)), (48000, 48000 * u32::from(stride)));
    assert_eq!((u16_at(32), u16_at(34)), (stride, stride * 4));
    assert_eq!(&bytes[36..40], b"data");
    assert_eq!(u32_at(40) as usize + 44, bytes.len());
    assert_eq!(u32_at(40) % u32::from(stride), 0);
    bytes[44..]
        .chunks_exact(stride as usize)
        .map(|frame| {
            std::array::from_fn(|c| {
                let sample = if float {
                    f32::from_le_bytes(frame[4 * c..4 * c + 4].try_into().unwrap())
                } else {
                    i16::from_le_bytes(frame[2 * c..2 * c + 2].try_into().unwrap()) as f32 / 32768.
                };
                assert!(sample.is_finite());
                sample
            })
        })
        .collect()
}

fn gain() -> Command {
    Command {
        version: 1,
        session_id: "session".into(),
        epoch: 5,
        base_revision: 0,
        request_id: "gain-1".into(),
        operation: "applyTransaction".into(),
        args: CommandArgs {
            edits: vec![Edit {
                channel_id: "main".into(),
                param: "input.gainDb".into(),
                value: -6.,
            }],
        },
    }
}

struct Playback {
    player: Player,
    control: Control,
    source: Vec<[f32; 2]>,
    played: usize,
    version: u64,
    paused: bool,
    looping: bool,
    outputs: usize,
    splits: usize,
    clocks: Vec<Value>,
    dry: Vec<[f32; 2]>,
}

impl Playback {
    fn load(player: Player) -> Self {
        let file = Path::new(env!("CARGO_MANIFEST_DIR"))
            .ancestors()
            .nth(2)
            .unwrap()
            .join("tests/fixtures/input/classroom.wav");
        let source = wav(&file, false);
        assert_eq!(source.len(), 48000);
        assert!(player.suppressed());
        let mut this = Self {
            player,
            control: Control::default(),
            source,
            played: 0,
            version: 0,
            paused: false,
            looping: false,
            outputs: 0,
            splits: 0,
            clocks: vec![],
            dry: vec![],
        };
        this.player
            .prepare(Action::Load { demo: false }, Some(file))
            .unwrap();
        let start = Instant::now();
        while !this.player.prepared().unwrap() {
            assert!(start.elapsed() < TIMEOUT, "媒体预读超时");
            thread::sleep(Duration::from_millis(2));
        }
        this
    }

    // 独立游标只按请求和块长推进，不能从回执或录制事件反推期望原声。
    fn expect_block(&mut self, at: u64, n: usize) {
        let duration = self.source.len();
        self.clocks.push(json!({
            "kind":"clock", "frame":at.to_string(), "sessionFrame":self.dry.len().to_string(),
            "data":{
                "playbackVersion":self.version, "position":(self.played % duration).to_string(),
                "state":if self.paused { "paused" } else { "playing" },
                "cycle":(self.played / duration).to_string(), "loop":self.looping
            }
        }));
        for i in 0..n {
            self.dry.push(if self.paused {
                [0.; 2]
            } else {
                self.source[(self.played + i) % duration]
            });
        }
    }

    fn render(&mut self, graph: &mut Graph, n: usize, action: Option<Action>, recording: bool) {
        let at = graph.frame();
        if let Some(op) = action {
            self.player.submit(op).unwrap();
            self.version += 1;
            match op {
                Action::Pause => self.paused = true,
                Action::Play => self.paused = false,
                Action::Loop(on) => self.looping = on,
                Action::Load { .. } => (),
                _ => unreachable!(),
            }
        }
        let mut buffer = [f32::NAN; 2 * SPLIT];
        let out = &mut buffer[..2 * n];
        let (result, counts) = measure(|| graph.output(out, 2, &self.control));
        assert_eq!(counts, [0, 0], "图帧 {at}，块长 {n}");
        result.unwrap();
        self.outputs += 1;
        assert_eq!(graph.frame(), at + n as u64);
        assert!(out.iter().all(|x| x.is_finite()));
        if n > CAP {
            self.splits += 1;
            assert_eq!(graph.mixer().unwrap().output(Bus::Record)[0].len(), n - CAP);
        }
        let ack = self.player.poll().unwrap();
        assert_eq!(ack.is_some(), action.is_some());
        if let Some(p) = ack {
            assert_eq!((p.applied, p.version), (at, self.version));
            assert_eq!(
                p.payload(true)["position"],
                (self.played % self.source.len()).to_string()
            );
        }
        for offset in (0..n).step_by(CAP) {
            let len = CAP.min(n - offset);
            if recording {
                self.expect_block(at + offset as u64, len);
            }
            if !self.paused {
                self.played += len;
            }
        }
        let p = self.player.current().payload(true);
        assert_eq!(p["state"], if self.paused { "paused" } else { "playing" });
        assert_eq!(p["position"], (self.played % self.source.len()).to_string());
        assert_eq!(p["underruns"], 0);
    }
}

fn event(kind: &str, frame: u64, origin: u64, data: Value) -> Value {
    json!({"kind":kind,"frame":frame.to_string(),"sessionFrame":(frame-origin).to_string(),"data":data})
}

fn verify(dir: &Path, playback: &Playback, origin: u64, first: usize, pause: usize) {
    let session = recover(dir).unwrap();
    let n = playback.dry.len();
    assert_eq!(session.status, Status::Complete);
    assert_eq!(session.failure, None);
    assert!(session.source.is_none());
    assert_eq!(
        (session.frames, session.source_end),
        (n as u64, origin + n as u64)
    );
    assert_eq!(session.tracks.len(), 6);
    let second = first + playback.source.len() + PAUSE;
    // 跳过恢复和处理延迟，在两轮的同一源区间测量增益，避免把素材起伏当成调参效果。
    let window = 1024..4096;
    assert_eq!(
        &playback.dry[first + 1024..first + 4096],
        &playback.dry[second + 1024..second + 4096]
    );
    for (track, id) in session
        .tracks
        .iter()
        .zip(["raw1", "raw2", "raw3", "raw4", "voice", "mix"])
    {
        assert_eq!(track.id, id);
        assert_eq!(
            (track.sample_rate, track.start_frame, track.frame_count),
            (48000, origin, n as u64)
        );
        assert_eq!(track.segments.len(), 1);
        let seg = &track.segments[0];
        assert_eq!(
            (seg.frame, seg.session_frame, seg.n as usize),
            (origin, 0, n)
        );
        let pcm = wav(&track.segment_path(dir, 0), true);
        assert_eq!(pcm.len(), n);
        if id == "voice" || id == "mix" {
            assert!(pcm[pause + LATENCY_FRAMES..pause + PAUSE]
                .iter()
                .flatten()
                .all(|&x| x == 0.));
            let energy = |base: usize| {
                window
                    .clone()
                    .map(|i| {
                        pcm[base + i]
                            .iter()
                            .map(|&x| f64::from(x).powi(2))
                            .sum::<f64>()
                    })
                    .sum::<f64>()
            };
            let (before, after) = (energy(first), energy(second));
            assert!(before > 0. && after > 0., "{id} 缺少有效信号");
            let db = 10. * (after / before).log10();
            println!("{id} 同源窗口增益变化 {db:.3} dB");
            assert!((db + 6.).abs() < 0.3, "{id} 增益不符 {db}");
        } else {
            for (i, frame) in pcm.iter().enumerate() {
                let expected = if id == "raw1" {
                    playback.dry[i]
                } else {
                    [0.; 2]
                };
                assert_eq!(
                    frame.map(f32::to_bits),
                    expected.map(f32::to_bits),
                    "{id} 会话帧 {i}"
                );
            }
        }
    }
}

#[test]
fn local_media_records_six_tracks_across_pause_gain_and_loop() {
    assert_eq!(measure(|| drop(black_box(Box::new(1u64)))).1, [1, 1]);
    let root = Temp::new();
    let mut graph = Graph::silence_mixer(48000).unwrap();
    let mut console = graph.connect("session", 5).unwrap();
    let mut deck = graph.recording(None).unwrap();
    let mut media = Playback::load(graph.media(true).unwrap());
    media.render(&mut graph, 127, Some(Action::Load { demo: false }), false);
    media.render(&mut graph, 17, Some(Action::Loop(true)), false);
    media.render(&mut graph, PAUSE, Some(Action::Pause), false);

    // 在暂停状态等写盘侧就绪，开录首块以实际回执定位，预卷不进入会话。
    let initial = json!({"initial":console.values(),"revision":console.revision()});
    deck.start(&root.0, TAKE, 5, initial.clone()).unwrap();
    let start = Instant::now();
    loop {
        if let Some(ack) = deck.poll().unwrap() {
            assert_eq!(ack, StartRecording);
            break;
        }
        assert!(start.elapsed() < TIMEOUT, "开录超时");
        media.render(&mut graph, PAUSE, None, false);
        thread::sleep(Duration::from_millis(1));
    }
    let origin = graph.frame() - PAUSE as u64;
    assert_eq!(
        (deck.meter().start, deck.meter().frames),
        (origin, PAUSE as u64)
    );
    media.expect_block(origin, PAUSE);
    let first = media.dry.len();
    media.render(&mut graph, SPLIT, Some(Action::Play), true);
    media.render(&mut graph, SPLIT, None, true);
    media.render(&mut graph, SPLIT, None, true);

    let patch = graph.frame();
    assert!(matches!(
        console.submit(gain()),
        Ok(TransactionReceipt::Accepted(_))
    ));
    media.render(&mut graph, SPLIT, None, true);
    let receipt = console.poll().unwrap().unwrap();
    assert_eq!(receipt.applied_frame, patch.to_string());
    assert_eq!(receipt.revision, 1);
    deck.patch(&receipt);
    let pause = media.dry.len();
    media.render(&mut graph, PAUSE, Some(Action::Pause), true);
    media.render(&mut graph, SPLIT, Some(Action::Play), true);
    while media.played < media.source.len() + 5000 {
        media.render(&mut graph, SPLIT, None, true);
        assert_eq!(deck.meter().frames, media.dry.len() as u64);
    }
    let end = graph.frame();
    deck.request(StopRecording).unwrap();
    media.render(&mut graph, 127, None, false);
    let stop = Instant::now();
    loop {
        if let Some(ack) = deck.poll().unwrap() {
            assert_eq!(ack, StopRecording);
            break;
        }
        assert!(stop.elapsed() < TIMEOUT, "停录超时");
        thread::sleep(Duration::from_millis(1));
    }
    let meter = deck.meter();
    assert_eq!(
        (meter.applied, meter.frames, meter.queued),
        (end, end - origin, 0)
    );
    let dir = root.0.join(TAKE);
    verify(&dir, &media, origin, first, pause);
    let log = fs::read_to_string(dir.join("events.ndjson")).unwrap();
    let mut clocks = media.clocks.iter();
    let mut events = [
        event("record", origin, origin, Value::Null),
        event("graph", origin, origin, initial),
        event(
            "patch",
            patch,
            origin,
            json!({"revision":1,"effectiveValues":receipt.effective_values}),
        ),
        event("stop", end, origin, Value::Null),
    ]
    .into_iter();
    for line in log.lines() {
        let actual: Value = serde_json::from_str(line).unwrap();
        if actual["kind"] == "clock" {
            assert_eq!(&actual, clocks.next().unwrap());
        } else {
            let expected: Value =
                serde_json::from_str(&events.next().unwrap().to_string()).unwrap();
            assert_eq!(actual, expected);
        }
    }
    assert_eq!((clocks.len(), events.len()), (0, 0));
    println!(
        "六轨各 {} 帧，时钟 {} 条，渲染 {} 次，CAP 拆块 {} 次，分配/释放 0/0",
        meter.frames,
        media.clocks.len(),
        media.outputs,
        media.splits
    );
}
