//! 独立测试进程：仅统计执行采集和渲染回调的线程，不统计控制操作或后台写盘。
use audiolens_engine::{
    graph::Graph,
    lifecycle::Control,
    mixer::Bus,
    record_queue::{Action, Action::*, Clock, Deck},
    recorder::{recover, Status, Track},
    transaction::{Command, CommandArgs, Edit, TransactionReceipt},
};
use serde_json::{json, Value};
use std::{
    alloc::{GlobalAlloc, Layout, System},
    fs,
    hint::black_box,
    path::{Path, PathBuf},
    sync::atomic::{AtomicUsize, Ordering::Relaxed},
    thread,
    time::{Duration, Instant, SystemTime, UNIX_EPOCH},
};

const PACKET: usize = 441;
const BLOCK: usize = 480;
const SPLIT: usize = 2113;
const SIZES: [usize; 9] = [1, 127, 352, 17, 463, 513, 927, SPLIT, 287];
const TAKE: &str = "take-06";

struct Counting;
static OWNER: AtomicUsize = AtomicUsize::new(0);
static COUNTS: [AtomicUsize; 2] = [const { AtomicUsize::new(0) }; 2];

#[cfg(windows)]
fn thread_id() -> usize {
    // Windows GNU 的 TLS 初始化可能分配内存，分配器内直接使用系统线程号。
    unsafe { windows::Win32::System::Threading::GetCurrentThreadId() as usize }
}

#[cfg(not(windows))]
fn thread_id() -> usize {
    // 常量初始化、无析构的线程标记；不能把写盘线程的堆操作算进来。
    thread_local! { static TOKEN: u8 = const { 0 }; }
    TOKEN.with(|token| token as *const u8 as usize)
}

fn count(index: usize) {
    let owner = OWNER.load(Relaxed);
    if owner != 0 && owner == thread_id() {
        COUNTS[index].fetch_add(1, Relaxed);
    }
}

// 默认 realloc 和 alloc_zeroed 也经过以下入口。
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

#[global_allocator]
static ALLOCATOR: Counting = Counting;

fn measure<T>(callback: impl FnOnce() -> T) -> (T, [usize; 2]) {
    let id = thread_id();
    assert_ne!(id, 0);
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
        let dir = std::env::temp_dir().join(format!("al-rec-alloc-{}-{nonce}", std::process::id()));
        fs::create_dir(&dir).unwrap();
        Self(dir)
    }
}

impl Drop for Temp {
    fn drop(&mut self) {
        if let Err(e) = fs::remove_dir_all(&self.0) {
            assert!(thread::panicking(), "录制测试临时目录清理失败: {e}");
        }
    }
}

#[derive(Default)]
struct Audio {
    packets: usize,
    outputs: usize,
    splits: usize,
    control: Control,
}

fn sample(i: u64) -> [f32; 2] {
    [
        (1 + i % 997) as f32 / 4096.,
        -((1 + i % 521) as f32) / 2048.,
    ]
}

impl Audio {
    fn packet(&mut self, g: &mut Graph) {
        let at = g.counters().input_frames;
        let mut pcm = [0.; 2 * PACKET];
        for (i, pair) in pcm.chunks_exact_mut(2).enumerate() {
            pair.copy_from_slice(&sample(at + i as u64));
        }
        let clock = Clock {
            device_frame: (1 << 35) + at,
            time_100ns: (1 << 54) + at * 10_000_000 / 44100,
            flags: 0,
        };
        let (result, counts) = measure(|| g.packet(Some(&pcm), 2, PACKET, clock));
        assert_eq!(counts, [0, 0], "packet at {at}");
        result.unwrap();
        assert_eq!(g.counters().input_frames, at + PACKET as u64);
        self.packets += 1;
    }

    fn output(&mut self, g: &mut Graph, n: usize) {
        let at = g.frame();
        let mut buf = [f32::NAN; 2 * SPLIT];
        let out = &mut buf[..2 * n];
        let (result, counts) = measure(|| g.output(out, 2, &self.control));
        assert_eq!(counts, [0, 0], "output at {at}, n={n}");
        result.unwrap();
        assert_eq!(g.frame(), at + n as u64);
        assert!(out.iter().all(|x| x.is_finite()));
        if self.control.muted() {
            assert!(out.iter().all(|&x| x == 0.));
        }
        if n == SPLIT {
            assert_eq!(
                g.mixer().unwrap().output(Bus::Record)[0].len(),
                SPLIT - 2048
            );
            self.splits += 1;
        }
        self.outputs += 1;
    }

    fn step(&mut self, g: &mut Graph) {
        self.packet(g);
        self.output(g, BLOCK);
    }

    fn activate(&mut self, g: &mut Graph, deck: &mut Deck, action: Action) -> u64 {
        let before = deck.meter().frames;
        let requested = g.frame();
        let deadline = Instant::now() + Duration::from_secs(15);
        loop {
            if let Some(ack) = deck.poll().unwrap() {
                assert_eq!(ack, action);
                break;
            }
            assert!(Instant::now() < deadline, "等待 {action:?} 超时");
            assert_eq!(deck.meter().frames, before);
            self.step(g);
            thread::sleep(Duration::from_millis(1));
        }
        let at = g.frame() - BLOCK as u64;
        let meter = deck.meter();
        assert!(at > requested, "未经历原声预卷");
        assert_eq!((meter.applied, meter.applied_frames), (at, before));
        assert_eq!(meter.frames, before + BLOCK as u64);
        at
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
            edits: vec![Edit {
                channel_id: "main".into(),
                param: "input.gainDb".into(),
                value: -6.,
            }],
        },
    }
}

fn check_files(dir: &Path, track: &Track, spans: &[(u64, u64)], muted: u64) {
    assert_eq!(track.segments.len(), spans.len());
    assert!(track.journal.is_empty());
    let mut total = 0;
    for (i, &(start, end)) in spans.iter().enumerate() {
        let seg = &track.segments[i];
        assert_eq!(
            (seg.frame, seg.session_frame, seg.n as u64),
            (start, total, end - start)
        );
        let bytes = fs::read(track.segment_path(dir, i)).unwrap();
        assert_eq!(&bytes[..4], b"RIFF");
        assert_eq!(bytes.len() as u64, 44 + 8 * (end - start));
        let mut audible = false;
        for (j, pair) in bytes[44..].chunks_exact(8).enumerate() {
            let frame = start + j as u64;
            let pcm = [0, 4].map(|k| f32::from_le_bytes(pair[k..k + 4].try_into().unwrap()));
            assert!(pcm.iter().all(|x| x.is_finite()));
            audible |= pcm.iter().any(|x| x.abs() > 0.001);
            if track.id == "raw1" {
                assert_eq!(pcm, sample(frame));
            } else if track.id == "mix" && frame >= muted {
                assert_eq!(pcm, [0., 0.]);
            }
        }
        assert!(audible, "{} 段 {i} 未录到信号", track.id);
        total += end - start;
    }
    assert_eq!(track.frame_count, total);
}

#[test]
fn resident_recording_callbacks_never_touch_heap() {
    let (_, calibration) = measure(|| drop(black_box(Box::new(1_u64))));
    assert_eq!(calibration, [1, 1]);
    let root = Temp::new();
    let mut g = Graph::mixed(48000, [Some((44100, 441)), None, None, None]).unwrap();
    let mut console = g.connect("session", 5).unwrap();
    let mut deck = g.recording(Some(2)).unwrap();
    let mut audio = Audio::default();
    audio.packet(&mut g);
    audio.packet(&mut g);
    audio.step(&mut g);
    let initial = json!({"initial":console.values(),"revision":console.revision()});
    deck.start(&root.0, TAKE, 5, initial).unwrap();
    // 首次 poll 之前即使文件已打开，也未发布批准请求。
    audio.step(&mut g);
    assert_eq!((deck.meter().frames, deck.meter().queued), (0, 0));
    let mut spans = vec![];
    let mut limits = vec![];
    let mut saved = 0;
    let mut patch = 0;
    let mut muted = 0;
    for action in [StartRecording, ResumeRecording] {
        if action == ResumeRecording {
            deck.request(action).unwrap();
        }
        let requested = g.counters().input_frames;
        let origin = audio.activate(&mut g, &mut deck, action);
        let read = g.counters().input_frames - g.depth() as u64;
        saved += BLOCK as u64;
        for (i, n) in SIZES.into_iter().enumerate() {
            // 按实际水位补齐完整采集包，大回调必须走图内部分包路径。
            while g.depth() < 800 + (n * PACKET).div_ceil(BLOCK) {
                audio.packet(&mut g);
            }
            let apply = action == StartRecording && i == 1;
            if apply {
                patch = g.frame();
                assert!(matches!(
                    console.submit(automation()),
                    Ok(TransactionReceipt::Accepted(_))
                ));
                assert!(console.poll().unwrap().is_none());
            }
            if action == ResumeRecording && n == SPLIT {
                muted = g.frame();
                audio.control.emergency();
                assert!(audio.control.muted());
            }
            audio.output(&mut g, n);
            if apply {
                let receipt = console.poll().unwrap().unwrap();
                assert_eq!(receipt.applied_frame, patch.to_string());
                assert_eq!(receipt.revision, 1);
                deck.patch(&receipt);
            }
            saved += n as u64;
            assert_eq!(deck.meter().frames, saved);
        }
        let end = g.frame();
        spans.push((origin, end));
        // 边界回调前的最后一包仍属于原声轨。
        audio.packet(&mut g);
        limits.push((requested, read, g.counters().input_frames));
        let command = if action == StartRecording {
            PauseRecording
        } else {
            StopRecording
        };
        deck.request(command).unwrap();
        assert_eq!(deck.poll().unwrap(), None);
        audio.output(&mut g, BLOCK);
        let deadline = Instant::now() + Duration::from_secs(15);
        loop {
            if let Some(ack) = deck.poll().unwrap() {
                assert_eq!(ack, command);
                break;
            }
            assert!(Instant::now() < deadline, "等待 {command:?} 超时");
            thread::sleep(Duration::from_millis(1));
        }
        let meter = deck.meter();
        assert_eq!(
            (meter.applied, meter.applied_frames, meter.frames),
            (end, saved, saved)
        );
        for _ in 0..3 {
            audio.step(&mut g);
            assert_eq!(deck.meter().frames, saved);
        }
    }
    let meter = deck.meter();
    assert_eq!((meter.start, meter.queued), (spans[0].0, 0));
    assert!((1..=meter.capacity).contains(&meter.peak));
    let c = g.counters();
    assert_eq!(
        c.underflows + c.overflows + c.invalid_samples + c.startup_frames,
        0
    );
    assert_eq!(audio.splits, 2);
    let dir = root.0.join(TAKE);
    let session = recover(&dir).unwrap();
    assert_eq!(session.status, Status::Complete);
    assert_eq!(session.failure, None);
    assert_eq!((session.frames, session.source_end), (saved, spans[1].1));
    assert_eq!(session.tracks.len(), 3);
    for (track, id) in session.tracks.iter().zip(["aligned1", "voice", "mix"]) {
        assert_eq!(track.id, id);
        assert_eq!(track.frame_count, saved);
        check_files(&dir, track, &spans, muted);
    }
    let raw = session.source.as_ref().unwrap();
    assert_eq!(raw.id, "raw1");
    assert_eq!(raw.segments.len(), 2);
    let mut raw_spans = vec![];
    for (seg, (requested, read, end)) in raw.segments.iter().zip(limits) {
        assert!((requested..read).contains(&seg.frame));
        assert_eq!(seg.frame % PACKET as u64, 0);
        raw_spans.push((seg.frame, end));
    }
    check_files(&dir, raw, &raw_spans, muted);
    let events = fs::read_to_string(dir.join("events.ndjson")).unwrap();
    for (kind, frame) in [("patch", patch), ("emergency", muted)] {
        let at = frame.to_string();
        assert!(events.lines().any(|line| {
            let value: Value = serde_json::from_str(line).unwrap();
            value["kind"] == kind && value["frame"] == at
        }));
    }
    println!("calibration {calibration:?}, {} packets, {} outputs ({} split), {} graph frames, {saved} recorded, {} raw, allocations/deallocations [0, 0]", audio.packets, audio.outputs, audio.splits, g.frame(), raw.frame_count);
}
