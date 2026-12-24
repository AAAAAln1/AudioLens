//! 离线数字总线测试。正交投影使用整秒窗口，不依赖被测内核的电平读数。
use audiolens_engine::{lifecycle::Control, mixer::*, Fault};
use audiolens_live::CAP;
use std::f64::consts::TAU;

const HZ: [usize; 4] = [317, 613, 997, 1511];
const BUSES: [Bus; 3] = [Bus::Program, Bus::Monitor, Bus::Record];
const BLOCKS: [usize; 6] = [1, 127, 240, 17, 480, 513];

fn linear(db: f64) -> f64 {
    10f64.powf(db / 20.)
}
fn db(v: f64) -> f64 {
    20. * v.log10()
}

fn tones(rate: usize) -> [Vec<f32>; 4] {
    HZ.map(|hz| {
        (0..rate)
            .map(|i| (linear(-24.) * (TAU * hz as f64 * i as f64 / rate as f64).sin()) as f32)
            .collect()
    })
}

fn amplitude(samples: &[f32], hz: usize) -> f64 {
    let mut re = 0.;
    let mut im = 0.;
    for (i, x) in samples.iter().enumerate() {
        let (s, c) = (TAU * hz as f64 * i as f64 / samples.len() as f64).sin_cos();
        re += *x as f64 * c;
        im += *x as f64 * s;
    }
    2. * re.hypot(im) / samples.len() as f64
}

fn flat() -> Scene {
    Scene {
        channels: std::array::from_fn(|_| Some(Params::new())),
        bus_mute: [false; 3],
    }
}

fn set(scene: &mut Scene, index: usize, key: &str, value: f64) {
    scene.channels[index]
        .as_mut()
        .unwrap()
        .insert(key.into(), value);
}

fn render(m: &mut Mixer, data: &[Vec<f32>; 4], blocks: &[usize]) -> [[Vec<f32>; 2]; 3] {
    let n = data[0].len();
    let mut out = BUSES.map(|_| [Vec::with_capacity(n), Vec::with_capacity(n)]);
    let mut start = 0;
    let control = Control::default();
    for &size in blocks.iter().cycle() {
        let end = n.min(start + size);
        let input = data.each_ref().map(|x| Input::Mono(&x[start..end]));
        m.process(input, end - start, &control).unwrap();
        for (bus, dst) in BUSES.into_iter().zip(&mut out) {
            for (v, pcm) in dst.iter_mut().zip(m.output(bus)) {
                v.extend_from_slice(pcm);
            }
        }
        if end == n {
            break;
        }
        start = end;
    }
    out
}

#[test]
fn t05_all_cells_gain_and_isolation() {
    let mut worst_error = 0_f64;
    let mut worst_leak = 0_f64;
    let mut checks = 0;
    for rate in [44100, 48000, 96000] {
        let tones = tones(rate);
        let mut scene = flat();
        let levels = [-3., -6., -9., -12.];
        for (i, level) in levels.iter().enumerate() {
            set(&mut scene, i, "level", *level);
        }
        for pass in 0..4 {
            // 每路轮流送往三条总线或静音。每格都有通和断的对照。
            for i in 0..4 {
                let dest = (i + pass) % 4;
                set(&mut scene, i, "mute", if dest == 3 { 1. } else { 0. });
                for b in 0..3 {
                    set(
                        &mut scene,
                        i,
                        &format!("send{b}"),
                        if dest == b || dest == 3 {
                            100. - b as f64 * 25.
                        } else {
                            0.
                        },
                    );
                }
            }
            let mut m = Mixer::new(&scene.prepare(rate as u32).unwrap()).unwrap();
            let first = render(&mut m, &tones, &BLOCKS);
            let out = render(&mut m, &tones, &BLOCKS);
            for (b, bus) in out.iter().enumerate() {
                let source = (b + 4 - pass) % 4;
                let gain = linear(levels[source]) * (1. - b as f64 * 0.25);
                for (ch, pcm) in bus.iter().enumerate() {
                    // 启动段也不能短暂出现目标以外的标识音。
                    for (i, &v) in first[b][ch].iter().enumerate() {
                        let x = i
                            .checked_sub(64)
                            .map_or(0., |j| tones[source][j] as f64 * gain);
                        assert!((v as f64 - x).abs() < 1e-6);
                    }
                    for (i, hz) in HZ.into_iter().enumerate() {
                        let a = amplitude(pcm, hz);
                        if i == source {
                            let error = (db(a) + 24. - db(gain)).abs();
                            assert!(error <= 0.3, "{rate} Hz bus {b} input {i}: {error} dB");
                            worst_error = worst_error.max(error);
                        } else {
                            assert!(
                                a <= linear(-90.),
                                "{rate} Hz bus {b} input {i}: {} dBFS",
                                db(a)
                            );
                            worst_leak = worst_leak.max(a);
                        }
                        checks += 1;
                    }
                }
            }
        }
    }
    println!(
        "T05 {checks} checks, max gain error {worst_error:.9} dB, max leakage {:.3} dBFS",
        db(worst_leak)
    );
}

#[test]
fn solo_pre_pan_and_record_do_not_change_program() {
    let mut scene = flat();
    set(&mut scene, 0, "level", -12.);
    set(&mut scene, 0, "pre", 1.);
    set(&mut scene, 0, "pan", 1.);
    set(&mut scene, 0, "solo", 1.);
    let data = tones(48000);
    let mut m = Mixer::new(&scene.prepare(48000).unwrap()).unwrap();
    let out = render(&mut m, &data, &BLOCKS);
    for i in 64..48000 {
        let x = data[0][i - 64];
        let rest: f32 = data[1..].iter().map(|v| v[i - 64]).sum();
        assert!((out[0][0][i] - rest).abs() < 1e-6);
        assert!((out[0][1][i] - rest - x * linear(-12.) as f32).abs() < 1e-6);
        for ch in 0..2 {
            assert!((out[1][ch][i] - x).abs() < 1e-6);
            assert!((out[2][ch][i] - rest - x).abs() < 1e-6);
        }
    }
    set(&mut scene, 0, "solo", 0.);
    m.apply(&scene.prepare(48000).unwrap()).unwrap();
    let changed = render(&mut m, &data, &BLOCKS);
    assert_eq!(out[0][0][64..], changed[0][0][64..]);
    assert_eq!(out[2][1][64..], changed[2][1][64..]);
    assert!((changed[1][0][47000] - changed[2][0][47000]).abs() < 1e-6);
}

#[test]
fn live_solo_isolates_from_first_monitor_send_frame() {
    let data = tones(48000);
    for pre in [0., 1.] {
        let mut scene = flat();
        for i in 0..4 {
            set(&mut scene, i, "pre", pre);
            set(&mut scene, i, "level", -6.);
            set(&mut scene, i, "send2", 50.);
        }
        let plan = scene.prepare(48000).unwrap();
        let mut reference = Mixer::new(&plan).unwrap();
        let mut live = Mixer::new(&plan).unwrap();
        let level = if pre == 0. { linear(-6.) } else { 1. };
        let mut previous = 0b1111;
        assert!(render(&mut live, &data, &BLOCKS) == render(&mut reference, &data, &BLOCKS));
        for solo in [0b0001, 0b0110, 0b0100, 0] {
            for i in 0..4 {
                set(&mut scene, i, "solo", ((solo >> i) & 1) as f64);
            }
            live.apply(&scene.prepare(48000).unwrap()).unwrap();
            let actual = render(&mut live, &data, &BLOCKS);
            let baseline = render(&mut reference, &data, &BLOCKS);
            for b in [0, 2] {
                assert!(actual[b] == baseline[b]);
            }
            let allowed = if solo == 0 { 0b1111 } else { solo };
            // 发送切换只需等待总线前瞻；输入标识音则经历两级延迟。
            for frame in 32..48000 {
                let src = (frame + 48000 - LATENCY_FRAMES) % 48000;
                let fade = 1. - (-((frame - 31) as f64) / 480.).exp();
                let mut expected = 0.;
                for (i, tone) in data.iter().enumerate() {
                    if allowed & (1 << i) != 0 {
                        let gain = if previous & (1 << i) == 0 { fade } else { 1. };
                        expected += tone[src] as f64 * gain;
                    }
                }
                for pcm in &actual[1] {
                    let error = (pcm[frame] as f64 - expected * level).abs();
                    assert!(error < 1e-6, "{pre} {solo} {frame}: {error}");
                }
            }
            previous = allowed;
        }
    }
}

#[test]
fn multiple_keys_hold_attack_release_and_muted_key() {
    let mut scene = flat();
    for i in [0, 2] {
        set(&mut scene, i, "side", 1.);
        for b in 0..3 {
            set(&mut scene, i, &format!("send{b}"), 0.);
        }
    }
    set(&mut scene, 1, "duck", 1.);
    set(&mut scene, 1, "bypass", 1.);
    let mut m = Mixer::new(&scene.prepare(48000).unwrap()).unwrap();
    let mut data = std::array::from_fn(|_| vec![0.; 120000]);
    data[1].fill(0.1);
    data[0].fill(0.001);
    data[0][4800..14400].fill(0.1);
    data[2][19200..28800].fill(-0.1);
    let out = render(&mut m, &data, &BLOCKS);
    let floor = linear(-12.);
    // 检测点取推子前，包络作用于已延迟的发送，之后还经过总线 32 帧。
    let gain = |i: usize| out[0][0][i + 32] as f64 / 0.1;
    assert!((gain(4799) - 1.).abs() < 1e-6);
    assert!((gain(4800 + 1440 - 1) - (floor + (1. - floor) * (-1_f64).exp())).abs() < 1e-5);
    assert!((db(gain(19200 - 1)) + 12.).abs() < 0.01);
    assert!((gain(28800 + 9600 - 1) - floor).abs() < 1e-5);
    assert!((gain(38400 + 21600 - 1) - (1. - (1. - floor) * (-1_f64).exp())).abs() < 1e-5);
    assert!(db(gain(38400 + 64800 - 1)).abs() <= 1.);
    println!(
        "duck {:.5} dB, release 3 tau {:.5} dB",
        db(gain(38399)),
        db(gain(103199))
    );
    set(&mut scene, 0, "mute", 1.);
    set(&mut scene, 2, "mute", 1.);
    let mut m = Mixer::new(&scene.prepare(48000).unwrap()).unwrap();
    let out = render(&mut m, &data, &[CAP]);
    assert!(out[0][0][64..].iter().all(|&x| x == 0.1));
    set(&mut scene, 1, "side", 1.);
    assert!(matches!(scene.prepare(48000), Err(Fault::RouteCycle)));
}

#[test]
fn protection_mute_emergency_and_missing_inputs() {
    let mut scene = flat();
    set(&mut scene, 1, "solo", 1.);
    set(&mut scene, 2, "pre", 1.);
    let plan = scene.prepare(48000).unwrap();
    let mut m = Mixer::new(&plan).unwrap();
    let control = Control::default();
    let loud = [Input::Mono(&[0.6; 512]); 4];
    m.process(loud, 512, &control).unwrap();
    for bus in BUSES {
        let peak = m.bus_meter(bus).unwrap().peak[0];
        assert!(peak > 0.1 && peak <= 0.891252);
        assert!(m.output(bus)[0]
            .iter()
            .all(|x| x.is_finite() && x.abs() <= 0.891252));
    }
    m.emergency(true);
    m.apply(&plan).unwrap();
    m.process(loud, 512, &control).unwrap();
    for bus in BUSES {
        assert_eq!(m.output(bus)[0], &[0.; 512]);
    }
    m.emergency(false);
    m.process([Input::Mono(&[0.; 512]); 4], 512, &control)
        .unwrap();
    for bus in BUSES {
        assert_eq!(m.output(bus)[0], &[0.; 512]);
    }
    let mut inputs = [Input::Missing; 4];
    inputs[0] = Input::Stereo(&[0.1; 512], &[-0.2; 512]);
    m.process(inputs, 512, &control).unwrap();
    assert!(m.tap(1, Tap::Processed).is_none());
    // 去掉总线的 32 帧前瞻后恰好经过 480 帧，即一个 10 ms 时间常数。
    let expected = -0.2 * (1. - (-1_f32).exp());
    assert!((m.output(Bus::Monitor)[1][511] - expected).abs() < 1e-6);
    for _ in 0..12 {
        m.process(inputs, 512, &control).unwrap();
    }
    assert!((m.output(Bus::Monitor)[1][511] + 0.2).abs() < 1e-6);
    assert!((m.meter(0, Tap::Input).unwrap().rms[1] - 0.2).abs() < 1e-6);
    control.emergency();
    m.emergency(false);
    m.process(inputs, 512, &control).unwrap();
    for bus in BUSES {
        assert_eq!(m.output(bus)[1], &[0.; 512]);
    }
}

#[test]
fn rejected_updates_and_invalid_pcm() {
    let mut scene = flat();
    let mut m = Mixer::new(&scene.prepare(44100).unwrap()).unwrap();
    let control = Control::default();
    assert_eq!(
        m.apply(&scene.prepare(48000).unwrap()),
        Err(Fault::InvalidParam)
    );
    for (key, v) in [
        ("level", 13.),
        ("send1", f64::NAN),
        ("solo", 0.5),
        ("missing", 1.),
        ("p0.hz", 20000.),
    ] {
        set(&mut scene, 0, key, v);
        assert!(scene.prepare(44100).is_err());
        scene.channels[0].as_mut().unwrap().remove(key);
    }
    assert!(scene.prepare(8000).is_err());
    let mut x = [0.125; CAP];
    x[0] = f32::NAN;
    x[1] = f32::INFINITY;
    let mut input = [Input::Missing; 4];
    input[3] = Input::Mono(&x);
    m.process(input, CAP, &control).unwrap();
    assert_eq!(m.meter(3, Tap::Input).unwrap().invalid, 4);
    assert_eq!(m.output(Bus::Program)[0][66..], x[2..CAP - 64]);
    for n in [0, CAP + 1, 128] {
        assert_eq!(m.process(input, n, &control), Err(Fault::InvalidParam));
        assert!(m.output(Bus::Program)[0].is_empty());
        assert_eq!(m.frame(), CAP as u64);
    }
}

#[test]
fn profile_routing_is_partition_invariant() {
    let data = tones(48000);
    for profile in [Profile::P1, Profile::P2, Profile::P4] {
        let scene = Scene::profile(profile);
        let plan = scene.prepare(48000).unwrap();
        let mut mixer = Mixer::new(&plan).unwrap();
        let out = render(&mut mixer, &data, &BLOCKS);
        let mut fixed = Mixer::new(&plan).unwrap();
        let reference = render(&mut fixed, &data, &[1024]);
        assert_eq!(mixer.frame(), 48000);
        assert!(out == reference);
        assert!(out[1].iter().flatten().all(|&x| x == 0.));
        assert!(out[0] == out[2]);
        for (i, hz) in HZ.into_iter().enumerate() {
            let a = amplitude(&out[0][0], hz);
            let connected = matches!(profile, Profile::P4) || i == 0;
            assert_eq!(mixer.tap(i, Tap::Processed).is_some(), connected);
            if connected {
                assert!(a > 0.001, "{profile:?} lost {hz} Hz");
                let input = mixer.tap(i, Tap::Input).unwrap()[0];
                let processed = mixer.tap(i, Tap::Processed).unwrap()[0];
                assert!(input
                    .iter()
                    .zip(processed)
                    .any(|(x, y)| (x - y).abs() > 1e-5));
            } else {
                // 开启动态处理会产生边带，缺路隔离由线性 T05 单独定量。
                assert!(a < 0.001);
            }
        }
    }
}

#[test]
fn live_fader_and_bus_mute_preserve_other_routes() {
    let data = tones(48000);
    let mut scene = flat();
    let mut m = Mixer::new(&scene.prepare(48000).unwrap()).unwrap();
    let before = render(&mut m, &data, &BLOCKS);
    set(&mut scene, 1, "level", -12.);
    scene.bus_mute[0] = true;
    m.apply(&scene.prepare(48000).unwrap()).unwrap();
    let transition = render(&mut m, &data, &BLOCKS);
    assert!(transition[0][0][512..].iter().all(|&v| v == 0.));
    let after = render(&mut m, &data, &BLOCKS);
    for b in [1, 2] {
        for (i, hz) in HZ.into_iter().enumerate() {
            let change = db(amplitude(&after[b][0], hz) / amplitude(&before[b][0], hz));
            let expected = if i == 1 { -12. } else { 0. };
            assert!((change - expected).abs() <= 0.3);
        }
    }
    set(&mut scene, 1, "pre", 1.);
    set(&mut scene, 1, "mute", 1.);
    m.apply(&scene.prepare(48000).unwrap()).unwrap();
    render(&mut m, &data, &BLOCKS);
    let muted = render(&mut m, &data, &BLOCKS);
    for b in [1, 2] {
        assert!(amplitude(&muted[b][0], 613) <= linear(-90.));
    }
}

#[test]
fn replacing_a_missing_filtered_source_cannot_replay_its_tail() {
    let plan = Scene::profile(Profile::P1).prepare(48000).unwrap();
    let mut m = Mixer::new(&plan).unwrap();
    let control = Control::default();
    m.process([Input::Mono(&[0.1; 1024]); 4], 1024, &control)
        .unwrap();
    m.process([Input::Missing; 4], 64, &control).unwrap();
    m.process([Input::Mono(&[0.; 512]); 4], 512, &control)
        .unwrap();
    assert_eq!(m.output(Bus::Program)[0], &[0.; 512]);
    assert_eq!(m.frame(), 1600);
}

#[test]
fn intersample_peak_after_summing_four_unlimited_sources() {
    // 12 kHz、相位偏移 π/4。四路相加的采样峰值只有 0.84，但采样间超过满幅。
    let x: [f32; CAP] = std::array::from_fn(|i| if i % 4 < 2 { 0.21 } else { -0.21 });
    let mut m = Mixer::new(&flat().prepare(48000).unwrap()).unwrap();
    m.process([Input::Mono(&x); 4], CAP, &Control::default())
        .unwrap();
    for i in 0..4 {
        assert_eq!(m.tap(i, Tap::PostFader).unwrap()[0][32..], x[..CAP - 32]);
    }
    // 用独立 96 点加窗 sinc，按 8 倍采样复算稳态段，排除首尾边界。
    let mut peak = 0_f64;
    for phase in 0..8 {
        let weights: [f64; 96] = std::array::from_fn(|i| {
            let t = (i as f64 - 47. - phase as f64 / 8.) * std::f64::consts::PI;
            if t == 0. {
                1.
            } else {
                t.sin() / t * (0.5 + 0.5 * (t / 48.).cos())
            }
        });
        let norm: f64 = weights.iter().sum();
        for bus in BUSES {
            for plane in m.output(bus) {
                let mut local = 0_f64;
                for window in plane[128..].windows(96) {
                    let y = window
                        .iter()
                        .zip(&weights)
                        .map(|(&v, &w)| v as f64 * w)
                        .sum::<f64>()
                        / norm;
                    local = local.max(y.abs());
                }
                assert!(local > 0.5 && db(local) <= -0.9);
                peak = peak.max(local);
            }
        }
    }
    println!("8x steady peak {:.5} dBTP", db(peak));
}

#[test]
fn custom_duck_depth_threshold_and_disabled_recovery() {
    let mut scene = flat();
    set(&mut scene, 0, "side", 1.);
    set(&mut scene, 0, "send0", 0.);
    for (name, value) in [
        ("duck", 1.),
        ("duckDepth", 6.),
        ("duckThreshold", -20.),
        ("duckAttack", 5.),
        ("hold", 0.),
        ("duckRelease", 20.),
    ] {
        set(&mut scene, 1, name, value);
    }
    let mut mixer = Mixer::new(&scene.prepare(48000).unwrap()).unwrap();
    let control = Control::default();
    for (key, expected) in [(0.09, 0.), (0.11, -6.), (0.11, 0.)] {
        let key = [key; 1024];
        let input = [
            Input::Mono(&key),
            Input::Mono(&[0.1; 1024]),
            Input::Missing,
            Input::Missing,
        ];
        for _ in 0..8 {
            mixer.process(input, 1024, &control).unwrap();
        }
        assert!((db(mixer.output(Bus::Program)[0][1023] as f64 / 0.1) - expected).abs() < 0.01);
        if expected < 0. {
            set(&mut scene, 1, "duck", 0.);
            mixer.apply(&scene.prepare(48000).unwrap()).unwrap();
        }
    }
}
