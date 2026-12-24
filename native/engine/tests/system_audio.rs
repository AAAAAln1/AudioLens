//! 只驱动内存 PCM、真实时钟桥和混音器，不枚举设备，不启动录音写盘线程。
use audiolens_engine::{
    console::Console,
    graph::Graph,
    lifecycle::Control,
    mixer::{Bus, Input, Mixer, Scene, Tap, LATENCY_FRAMES},
    transaction::{Command, CommandArgs, Edit, TransactionReceipt},
    Fault,
};
use std::alloc::{GlobalAlloc, Layout, System};
use std::f64::consts::TAU;
use std::sync::atomic::{AtomicUsize, Ordering::Relaxed};

const RATE: u32 = 48000;
const BLOCK: usize = 1920;
const LEAD: usize = 64 + 16; // 驱动周期和插值器右半窗

struct Counting;
#[global_allocator]
static ALLOCATOR: Counting = Counting;
static OWNER: AtomicUsize = AtomicUsize::new(0);
static HEAP: [AtomicUsize; 2] = [const { AtomicUsize::new(0) }; 2];

// Windows GNU 下避免在分配器内初始化线程局部存储。
#[cfg(windows)]
fn thread_id() -> usize {
    unsafe { windows::Win32::System::Threading::GetCurrentThreadId() as usize }
}

#[cfg(not(windows))]
fn thread_id() -> usize {
    thread_local! { static ID: u8 = const { 0 }; }
    ID.with(|v| v as *const u8 as usize)
}

fn count(index: usize) {
    let owner = OWNER.load(Relaxed);
    if owner != 0 && owner == thread_id() {
        HEAP[index].fetch_add(1, Relaxed);
    }
}

// 默认 realloc 和 alloc_zeroed 也经过这两个入口。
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

// 仅实时路径测试使用计数器，其他测试可并行运行。
fn measured(f: impl FnOnce()) -> [usize; 2] {
    OWNER.store(thread_id(), Relaxed);
    f();
    OWNER.store(0, Relaxed);
    HEAP.each_ref().map(|n| n.swap(0, Relaxed))
}

fn tone(i: usize, rate: u32, hz: f64) -> f32 {
    (TAU * hz * i as f64 / f64::from(rate)).cos() as f32
}

fn system(n: usize, rate: u32) -> Vec<f32> {
    (0..n)
        .flat_map(|i| {
            let x = 0.125 * tone(i, rate, 600.);
            [x, -x]
        })
        .collect()
}

fn microphone(n: usize, rate: u32) -> Vec<f32> {
    (0..n).map(|i| 0.08 * tone(i, rate, 1500.)).collect()
}

fn submit(console: &mut Console, revision: u64, param: &str, value: f64) {
    let cmd = Command {
        version: 1,
        session_id: "system".into(),
        epoch: 5,
        base_revision: revision,
        request_id: format!("main-{revision}"),
        operation: "applyTransaction".into(),
        args: CommandArgs {
            edits: vec![Edit {
                channel_id: "main".into(),
                param: param.into(),
                value,
            }],
        },
    };
    assert!(matches!(
        console.submit(cmd).unwrap(),
        TransactionReceipt::Accepted(_)
    ));
    assert!(console.poll().unwrap().is_none());
    assert_eq!(console.revision(), revision);
}

// 独立单路人声参考。先在测试中完成单声道折算和增益，避免用被测构造器计算期望值。
fn voice_reference(mic: &[f32], db: f32) -> Vec<f32> {
    let mut scene = Scene::default();
    scene.channels[0] = Some(
        [
            ("hpfOn", 1.),
            ("hpf", 80.),
            ("noise", 6.),
            ("essOn", 1.),
            ("compOn", 1.),
            ("ratio", 3.),
        ]
        .into_iter()
        .map(|(k, v)| (k.to_owned(), v))
        .collect(),
    );
    let mut mixer = Mixer::new(&scene.prepare(RATE).unwrap()).unwrap();
    let scale = 10_f32.powf(db / 20.);
    let input: Vec<_> = mic
        .iter()
        .map(|x| x * std::f32::consts::FRAC_1_SQRT_2 * scale)
        .collect();
    let mut voice = Vec::with_capacity(input.len());
    for data in input.chunks(BLOCK) {
        let mut sources = [Input::Missing; 4];
        sources[0] = Input::Mono(data);
        mixer
            .process(sources, data.len(), &Control::default())
            .unwrap();
        voice.extend_from_slice(mixer.tap(0, Tap::Processed).unwrap()[0]);
    }
    assert!(voice.iter().any(|v| v.abs() > 0.01));
    voice
}

fn check_ports(graph: &Graph, frames: [usize; 2]) {
    for (p, expected) in graph.port_counters().iter().zip(frames) {
        assert_eq!(p.input_frames, expected as u64);
        assert_eq!(
            p.underflows + p.overflows + p.startup_frames + p.invalid_samples,
            0
        );
        assert_eq!(p.ppm, 0.);
    }
}

#[test]
fn live_gain_bypass_and_emergency_preserve_mic_and_allocate_nothing() {
    assert_eq!(
        measured(|| drop(std::hint::black_box(Box::new(1_u64)))),
        [1, 1]
    );
    assert_eq!(LATENCY_FRAMES, 64);
    let n = 5 * BLOCK + LEAD;
    let pcm = system(n, RATE);
    let mic = microphone(n, RATE);
    for db in [-12.5, 0., 12.] {
        let voice = voice_reference(&mic, db);
        let mut graph = Graph::system_audio(RATE, (RATE, 64), Some((RATE, 64, db.into()))).unwrap();
        let mut console = graph.connect("system", 5).unwrap();
        let _deck = graph.recording(Some(2)).unwrap();
        let control = Control::default();
        let mut expected = vec![[0.; 2]; n];
        let mut out = vec![f32::NAN; 2 * BLOCK];
        let target = 10_f32.powf(-6. / 20.);
        let (mut gain, mut wet) = (1_f32, 1_f32);
        let mut sent = 0;
        for b in 0..5 {
            let at = b * BLOCK;
            match b {
                1 => submit(&mut console, 0, "input.gainDb", -6.),
                2 => submit(&mut console, 1, "bypass", 1.),
                3 => control.emergency(),
                _ => {}
            }
            let end = at + BLOCK + LEAD;
            out.fill(f32::NAN);
            let counts = measured(|| {
                graph
                    .push(Some(&pcm[2 * sent..2 * end]), 2, end - sent)
                    .unwrap();
                graph
                    .push_channel(1, Some(&mic[sent..end]), 1, end - sent)
                    .unwrap();
                graph.output(&mut out, 2, &control).unwrap();
            });
            assert_eq!(counts, [0, 0], "block {b}");
            sent = end;
            assert_eq!(graph.frame(), (at + BLOCK) as u64);
            check_ports(&graph, [end; 2]);
            if matches!(b, 1 | 2) {
                let receipt = console.poll().unwrap().unwrap();
                assert_eq!(receipt.revision, b as u64);
                assert_eq!(receipt.applied_frame, at.to_string());
                assert!(console.poll().unwrap().is_none());
            }
            let mix = graph.mixer().unwrap();
            let main = mix.tap(0, Tap::Processed).unwrap();
            let speech = mix.tap(1, Tap::Processed).unwrap();
            let program = mix.output(Bus::Program);
            let record = mix.output(Bus::Record);
            let monitor = mix.output(Bus::Monitor);
            for i in 0..BLOCK {
                // 10 ms 增益斜坡和 20 ms 干湿渐变从事务生效帧起算。
                if b == 1 && i < 480 {
                    gain += (target - gain) / (480 - i) as f32;
                }
                if b == 2 && i < 960 {
                    wet -= wet / (960 - i) as f32;
                }
                let t = at + i;
                for ch in 0..2 {
                    let x = pcm[2 * t + ch];
                    let y = if wet == 1. {
                        x * gain
                    } else {
                        x + wet * (x * gain - x)
                    };
                    assert_eq!(main[ch][i], y, "main {t}/{ch}");
                    assert_eq!(speech[ch][i], voice[t], "mic {db} dB {t}/{ch}");
                    expected[t + LATENCY_FRAMES][ch] = y + voice[t];
                    let sample = if b >= 3 { 0. } else { expected[t][ch] };
                    assert_eq!(out[2 * i + ch], sample, "output {t}/{ch}");
                    assert_eq!(program[ch][i], sample, "program {t}/{ch}");
                    assert_eq!(record[ch][i], sample, "record {t}/{ch}");
                    assert_eq!(monitor[ch][i], 0.);
                }
            }
        }
    }
}

#[test]
fn optional_mic_and_gain_contract() {
    for db in [-24.5, -0.25, 12.5, f64::NAN, f64::INFINITY] {
        assert!(matches!(
            Graph::system_audio(RATE, (RATE, 64), Some((RATE, 64, db))),
            Err(Fault::InvalidParam)
        ));
    }
    Graph::system_audio(RATE, (RATE, 64), Some((RATE, 64, -24.))).unwrap();
    let mut graph = Graph::system_audio(RATE, (RATE, 64), None).unwrap();
    assert_eq!(
        graph.push_channel(1, Some(&[1.]), 1, 1),
        Err(Fault::PermissionDenied)
    );
    let pcm = system(BLOCK + LEAD, RATE);
    graph.push(Some(&pcm), 2, BLOCK + LEAD).unwrap();
    let mut out = vec![f32::NAN; BLOCK * 2];
    graph.output(&mut out, 2, &Control::default()).unwrap();
    check_ports(&graph, [BLOCK + LEAD, 0]);
    let mix = graph.mixer().unwrap();
    assert!(mix.tap(1, Tap::Input).is_none());
    for (i, &v) in out.iter().enumerate() {
        let expected = i.checked_sub(128).map_or(0., |j| pcm[j]);
        assert_eq!(v, expected);
        assert_eq!(mix.output(Bus::Record)[i % 2][i / 2], expected);
    }
}

#[test]
fn record_keeps_both_sources_when_program_sends_only_mic() {
    let blocks = [1, 127, 240, 17, 480, 513, 1695];
    let total = blocks.iter().sum::<usize>();
    let pcm = system(total + LEAD, RATE);
    let mic = microphone(total + LEAD, RATE);
    let voice = voice_reference(&mic, 6.);
    let mut graph = Graph::system_audio(RATE, (RATE, 64), Some((RATE, 64, 6.))).unwrap();
    let mut console = graph.connect("system", 5).unwrap();
    let _deck = graph.recording(Some(2)).unwrap();
    submit(&mut console, 0, "send0", 0.);
    let control = Control::default();
    let mut at = 0;
    let mut sent = 0;
    for n in blocks {
        let end = at + n + LEAD;
        graph
            .push(Some(&pcm[2 * sent..2 * end]), 2, end - sent)
            .unwrap();
        graph
            .push_channel(1, Some(&mic[sent..end]), 1, end - sent)
            .unwrap();
        let mut out = vec![f32::NAN; 2 * n];
        graph.output(&mut out, 2, &control).unwrap();
        if at == 0 {
            let applied = console.poll().unwrap().unwrap();
            assert_eq!(applied.applied_frame, "0");
            assert_eq!(applied.revision, 1);
        }
        // 首块仅一帧，前瞻跨越回调边界，录音必须仍含反相的系统声。
        let record = graph.mixer().unwrap().output(Bus::Record);
        for i in 0..n {
            let source = (at + i).checked_sub(LATENCY_FRAMES);
            let speech = source.map_or(0., |t| voice[t]);
            for ch in 0..2 {
                let music = source.map_or(0., |t| pcm[2 * t + ch]);
                assert_eq!(out[2 * i + ch], speech, "program {at}+{i}/{ch}");
                assert_eq!(record[ch][i], music + speech, "record {at}+{i}/{ch}");
            }
        }
        at += n;
        sent = end;
        assert_eq!(graph.frame(), at as u64);
        check_ports(&graph, [sent; 2]);
    }
}

fn resampled(blocks: &[usize]) -> Vec<f32> {
    let mut graph = Graph::system_audio(RATE, (44100, 147), Some((96000, 320, 0.))).unwrap();
    let control = Control::default();
    let total = 19200;
    let pcm = system(total * 147 / 160 + 163, 44100);
    let mic = microphone(total * 2 + 336, 96000);
    let mut out = vec![f32::NAN; total * 2];
    let (mut at, mut a, mut b) = (0, 0, 0);
    // 按累计输出帧换算两路交付量。每次回调都保持一个周期加半窗的余量。
    for &n in blocks.iter().cycle() {
        let end = at + n;
        let next_a = end * 147 / 160 + 163;
        let next_b = end * 2 + 336;
        graph
            .push_channel(0, Some(&pcm[2 * a..2 * next_a]), 2, next_a - a)
            .unwrap();
        graph
            .push_channel(1, Some(&mic[b..next_b]), 1, next_b - b)
            .unwrap();
        graph
            .output(&mut out[2 * at..2 * end], 2, &control)
            .unwrap();
        check_ports(&graph, [next_a, next_b]);
        assert_eq!(graph.frame(), end as u64);
        let record = graph.mixer().unwrap().output(Bus::Record);
        let tail = (n - 1) % audiolens_live::CAP + 1;
        assert_eq!(record[0].len(), tail);
        for i in 0..tail {
            for ch in 0..2 {
                assert_eq!(record[ch][i], out[2 * (end - tail + i) + ch]);
            }
        }
        (at, a, b) = (end, next_a, next_b);
        if at == total {
            break;
        }
    }
    out
}

fn amplitude(signal: &[f64], hz: f64) -> f64 {
    let (mut re, mut im) = (0., 0.);
    for (i, x) in signal.iter().enumerate() {
        let (sin, cos) = (TAU * hz * i as f64 / f64::from(RATE)).sin_cos();
        re += x * cos;
        im += x * sin;
    }
    2. * re.hypot(im) / signal.len() as f64
}

#[test]
fn independent_clocks_preserve_both_frequencies_across_internal_and_external_splits() {
    let whole = resampled(&[3200]);
    let split = resampled(&[160, 480, 960, 1600]);
    for (i, (&a, &b)) in whole.iter().zip(&split).enumerate() {
        assert_eq!(a.to_bits(), b.to_bits(), "split sample {i}");
    }
    // 反相立体声取差得到系统声，取和得到单声道麦克风。稳态 200 ms 恰含整数个周期。
    let mut main = Vec::new();
    let mut mic = Vec::new();
    for pair in split[2 * 9600..].chunks_exact(2) {
        let (l, r) = (f64::from(pair[0]), f64::from(pair[1]));
        main.push((l - r) * 0.5);
        mic.push((l + r) * 0.5);
    }
    let a = amplitude(&main, 600.);
    let b = amplitude(&mic, 1500.);
    assert!((a - 0.125).abs() < 0.00001, "system {a}");
    assert!((0.025..0.031).contains(&b), "mic {b}");
    assert!(amplitude(&main, 1500.) < 1e-6);
    assert!(amplitude(&mic, 600.) < 1e-6);
}

#[test]
fn system_graphic_eq_centers_and_ab_restore_on_output_program_and_record() {
    const PEAK: f64 = 0.03125;
    let centers = [
        31.5, 63., 125., 250., 500., 1000., 2000., 4000., 8000., 16000.,
    ];
    for (band, hz) in centers.into_iter().enumerate() {
        let mut graph = Graph::system_audio(RATE, (RATE, 64), None).unwrap();
        let mut console = graph.connect("system", 5).unwrap();
        let control = Control::default();
        let mut out = vec![f32::NAN; 2 * BLOCK];
        let key = format!("g10.{band}");
        // 每块 40 ms，先等 400 ms 越过前瞻、交叉淡化和最低频滤波器的收敛期。
        // 31.5 / 63 Hz 分别测 2 / 1 秒，其余测 200 ms，均为整数周期。
        let blocks = match band {
            0 => 50,
            1 => 25,
            _ => 5,
        };
        let stages = [
            ("flat", 0., 0.),
            (key.as_str(), -12., -12.),
            ("eqOff", 1., 0.),
            ("eqOff", 0., -12.),
            ("bypass", 1., 0.),
            ("bypass", 0., -12.),
        ];
        let frames = (10 + blocks) * BLOCK;
        let pcm: Vec<_> = (0..stages.len() * frames + LEAD)
            .flat_map(|i| {
                let x = (PEAK * (TAU * hz * i as f64 / f64::from(RATE)).sin()) as f32;
                [x, x]
            })
            .collect();
        let mut sent = 0;
        for (stage, (param, value, expected)) in stages.into_iter().enumerate() {
            if stage > 0 {
                submit(&mut console, stage as u64 - 1, param, value);
            }
            let mut energy = [[0_f64; 2]; 3];
            for b in 0..10 + blocks {
                let end = stage * frames + (b + 1) * BLOCK + LEAD;
                graph
                    .push(Some(&pcm[2 * sent..2 * end]), 2, end - sent)
                    .unwrap();
                sent = end;
                out.fill(f32::NAN);
                graph.output(&mut out, 2, &control).unwrap();
                if stage > 0 && b == 0 {
                    let receipt = console.poll().unwrap().unwrap();
                    assert_eq!(receipt.revision, stage as u64);
                    assert_eq!(receipt.applied_frame, (stage * frames).to_string());
                }
                if b < 10 {
                    continue;
                }
                let mix = graph.mixer().unwrap();
                let program = mix.output(Bus::Program);
                let record = mix.output(Bus::Record);
                for ch in 0..2 {
                    for i in 0..BLOCK {
                        energy[0][ch] += f64::from(out[2 * i + ch]).powi(2);
                        energy[1][ch] += f64::from(program[ch][i]).powi(2);
                        energy[2][ch] += f64::from(record[ch][i]).powi(2);
                    }
                }
            }
            check_ports(&graph, [sent, 0]);
            let reference = (blocks * BLOCK) as f64 * PEAK.powi(2) / 2.;
            for (path, pair) in ["output", "program", "record"].into_iter().zip(energy) {
                let db = pair.map(|e| 10. * (e / reference).log10());
                if band == 5 {
                    eprintln!("{hz} Hz {param}={value} {path} L/R {db:.6?} dB");
                }
                assert!(
                    db.iter().all(|gain| (gain - expected).abs() <= 0.3),
                    "{key} {hz} Hz {param}={value} {path} L/R {db:?} dB, expected {expected} dB"
                );
            }
        }
    }
}
