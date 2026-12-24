use audiolens_live::space::{Effect, Effect::*, Params, Space, SpaceError};
use std::f64::consts::TAU;

const RATES: [u32; 3] = [44100, 48000, 96000];
const BLOCKS: [usize; 6] = [1, 127, 240, 17, 480, 513];
const EFFECTS: [Effect; 6] = [Robot, Phone, Radio, Tape, Reverb, Stage];

fn wet(effect: Effect) -> Params {
    Params {
        wet_percent: 100.0,
        ..Params::preset(effect)
    }
}

fn run(p: Params, fs: u32, mut l: Vec<f32>, mut r: Vec<f32>) -> (Vec<f32>, Vec<f32>) {
    let mut fx = Space::new(fs, p).unwrap();
    let mut i = 0;
    for n in BLOCKS.into_iter().cycle() {
        let j = (i + n).min(l.len());
        assert_eq!(fx.process(&mut l[i..j], &mut r[i..j]), Ok(j - i));
        if j == l.len() {
            break;
        }
        i = j;
    }
    (l, r)
}

fn impulse(n: usize) -> Vec<f32> {
    let mut x = vec![0.0; n];
    x[0] = 1.0;
    x
}

// 仅使用输出波形，拟合 Schroeder 能量曲线的 -5 至 -35 dB 段并外推。
fn rt60(l: &[f32], r: &[f32], fs: u32) -> f64 {
    let power = |i: usize| f64::from(l[i]).powi(2) + f64::from(r[i]).powi(2);
    let total = (0..l.len()).map(power).sum::<f64>();
    assert!(total > 0.0);
    let (mut e, mut n, mut x, mut y, mut xx, mut xy) = (0.0, 0.0, 0.0, 0.0, 0.0, 0.0);
    for i in (0..l.len()).rev() {
        e += power(i);
        let db = 10.0 * (e / total).log10();
        if (-35.0..=-5.0).contains(&db) {
            let t = i as f64 / fs as f64;
            n += 1.0;
            x += t;
            y += db;
            xx += t * t;
            xy += t * db;
        }
    }
    assert!(n > 100.0);
    -60.0 * (n * xx - x * x) / (n * xy - x * y)
}

#[test]
fn decay_and_tail() {
    for fs in RATES {
        for target in [0.1, 0.2, 0.5, 1.2, 2.5, 4.0] {
            let p = Params {
                rt60_s: target,
                ..wet(Reverb)
            };
            let mut fx = Space::new(fs, p).unwrap();
            fx.process(&mut [1.0], &mut [0.0]).unwrap();
            let n = fx.tail_frames();
            let (mut l, mut r) = (vec![1.0; n + 19], vec![1.0; n + 19]);
            let mut pos = 0;
            for block in BLOCKS.into_iter().cycle() {
                let end = (pos + block).min(n + 19);
                let count = fx.drain(&mut l[pos..end], &mut r[pos..end]).unwrap();
                pos += count;
                if pos == n {
                    fx.drain(&mut l[pos..], &mut r[pos..]).unwrap();
                    break;
                }
                assert!(count > 0);
            }
            assert_eq!(fx.tail_frames(), 0);
            assert!(l[n..].iter().chain(&r[n..]).all(|x| *x == 0.0));
            let measured = rt60(&l, &r, fs);
            println!("{fs} RT60 {target} -> {measured:.6}s");
            assert!((measured / target as f64 - 1.0).abs() <= 0.15);
            assert!(r.iter().any(|x| x.abs() > 0.001));
        }
    }
}

#[test]
fn stage_arrivals() {
    for rate in RATES {
        let n = rate as usize / 5;
        for flip in [false, true] {
            let (mut l, mut r) = (impulse(n), vec![0.0; n]);
            if flip {
                std::mem::swap(&mut l, &mut r);
            }
            let (l, r) = run(wet(Stage), rate, l, r);
            let (same, other) = if flip { (&r, &l) } else { (&l, &r) };
            for (channel, ms, level) in
                [(same, 25.0, 0.55), (other, 55.0, 0.36), (same, 125.0, 0.23)]
            {
                let time = |i: usize| i as f64 * 1000.0 / rate as f64;
                let (i, v) = channel
                    .iter()
                    .enumerate()
                    .filter(|(i, _)| (time(*i) - ms).abs() < 10.0)
                    .max_by(|a, b| a.1.abs().total_cmp(&b.1.abs()))
                    .unwrap();
                println!("{rate} stage {ms} -> {:.5} ms {v:.5} FS", time(i));
                assert!((time(i) - ms).abs() <= 2.0);
                check_level(*v as f64, level);
            }
        }
    }
}

fn check_level(value: f64, reference: f64) {
    let err = 20.0 * (value / reference).log10();
    assert!(err.abs() <= 1.0, "{value} vs {reference}, {err} dB");
}

// 单频正交投影。冲激响应不归一化，整周期正弦按峰值归一化。
fn magnitude(x: &[f32], fs: u32, hz: f64) -> f64 {
    let w = TAU * hz / fs as f64;
    let (mut a, mut b) = (0.0, 0.0);
    for (i, &s) in x.iter().enumerate() {
        let (sin, cos) = (i as f64 * w).sin_cos();
        a += s as f64 * cos;
        b += s as f64 * sin;
    }
    a.hypot(b)
}

fn tone(fs: u32, effect: Effect, amp: f64) -> Vec<f32> {
    let n = fs as usize;
    let x: Vec<_> = (0..3 * n)
        .map(|i| (amp * (TAU * 1000.0 * i as f64 / fs as f64).sin()) as f32)
        .collect();
    run(wet(effect), fs, x.clone(), x).0.split_off(n)
}

#[test]
fn measured_edges_and_radio_compression() {
    for fs in RATES {
        for (effect, lo, hi) in [(Phone, 300.0, 3400.0), (Radio, 450.0, 2900.0)] {
            let mut x = impulse(fs as usize / 10);
            x[0] = 0.01;
            let (h, r) = run(wet(effect), fs, x.clone(), vec![0.0; x.len()]);
            assert!(r.iter().all(|&s| s == 0.0));
            let gain = |f| magnitude(&h, fs, f) * 100.0;
            check_level(gain(1000.0), 1.0);
            for target in [lo, hi] {
                let (mut a, mut b) = (target * 0.5, target * 1.5);
                for _ in 0..20 {
                    let mid = (a + b) / 2.0;
                    if (gain(mid) < 0.5_f64.sqrt()) == (target == lo) {
                        a = mid;
                    } else {
                        b = mid;
                    }
                }
                println!("{fs} {effect:?} {target} -> {a:.4} Hz");
                assert!((a / target - 1.0).abs() <= 0.02);
                check_level(gain(target), 0.5_f64.sqrt());
            }
            for hz in [60.0, 12000.0] {
                // 独立模拟原型的归一化频率，双节幅频响应为 1/(1+u²)。
                let f = |v: f64| (std::f64::consts::PI * v / fs as f64).tan();
                let u = (f(hz) - f(lo) * f(hi) / f(hz)) / (f(hi) - f(lo));
                let expected = 1.0 / (1.0 + (2.0_f64.sqrt() - 1.0) * u * u);
                check_level(gain(hz), expected);
                assert!(gain(hz) < 0.25);
            }
        }
        let fundamental = |amp| magnitude(&tone(fs, Radio, amp), fs, 1000.0) / fs as f64;
        let delta = 20.0 * (fundamental(0.8) / fundamental(0.2)).log10();
        println!("{fs} radio +12.0412 dB -> {delta:.4} dB");
        // 4:1 RMS 后接 tanh，基波增量由独立正弦周期数值积分复算。
        let reference = |a: f64| {
            let peak = a * (0.1 * 2.0_f64.sqrt() / a).powf(0.75);
            (0..4096)
                .map(|i| {
                    let v = (TAU * i as f64 / 4096.0).sin();
                    (1.25 * peak * v).tanh() * v
                })
                .sum::<f64>()
        };
        let expected = 20.0 * (reference(0.8) / reference(0.2)).log10();
        assert!((delta - expected).abs() <= 0.5);
        assert!((12.0412 / delta / 4.0 - 1.0).abs() <= 0.05);
    }
}

// 在非整周期频点搜索弱边带时，使用周期 Hann 窗并补偿相干增益。
fn window(x: &mut [f32]) {
    let n = x.len() as f64;
    for (i, v) in x.iter_mut().enumerate() {
        *v *= (1.0 - (TAU * i as f64 / n).cos()) as f32;
    }
}

#[test]
fn sideband_meter_control() {
    let mut x: Vec<_> = (0..88200)
        .map(|i| {
            let t = TAU * i as f64 / 44100.0;
            ((1000.0 * t).sin() * (1.0 + 0.12 * (4.0 * t).cos())) as f32
        })
        .collect();
    let mag = |x: &[f32], f| magnitude(x, 44100, f) / 44100.0;
    assert!(mag(&x, 995.85) > mag(&x, 996.0));
    window(&mut x);
    assert!(mag(&x, 995.85) < mag(&x, 996.0));
    assert!((mag(&x, 996.0) - 0.06).abs() < 1e-6);
}

#[test]
fn modulation_and_distortion() {
    for fs in RATES {
        for (effect, offset) in [(Robot, 42.0), (Tape, 4.0)] {
            let mut x = tone(fs, effect, 0.5);
            window(&mut x);
            let amplitude = |hz| magnitude(&x, fs, hz) / fs as f64;
            let lp = |hz: f64| {
                let pole = (-TAU * 6500.0 / fs as f64).exp();
                (1.0 - pole)
                    / (1.0 + pole * pole - 2.0 * pole * (TAU * hz / fs as f64).cos()).sqrt()
            };
            for sign in [-1.0, 1.0] {
                let target = 1000.0 + sign * offset;
                let (hz, amp) = (-8..=8)
                    .map(|k| {
                        let f = target + k as f64 * 0.05;
                        (f, amplitude(f))
                    })
                    .max_by(|a, b| a.1.total_cmp(&b.1))
                    .unwrap();
                let expected = if effect == Robot {
                    0.25
                } else {
                    (0.75 - 0.75_f64.powi(3) / 4.0) * 0.06 * lp(target)
                };
                println!("{fs} {effect:?} {hz} Hz {amp:.7} FS expected {expected:.7}");
                assert!((hz - target).abs() <= offset * 0.02);
                check_level(amp, expected);
            }
            if effect == Tape {
                check_level(amplitude(3000.0), 0.75_f64.powi(3) / 12.0 * lp(3000.0));
            } else {
                assert!(amplitude(1000.0) < 1e-5);
            }
        }
    }
}

#[test]
fn mix_bypass_reset_and_blocks() {
    for fs in RATES {
        let n = fs as usize / 5;
        let input = |hz: f64| {
            (0..n)
                .map(|i| (0.2 * (TAU * hz * i as f64 / fs as f64).cos()) as f32)
                .collect::<Vec<_>>()
        };
        let dry = (input(317.0), input(613.0));
        for e in EFFECTS {
            let mut p = wet(e);
            let full = run(p, fs, dry.0.clone(), dry.1.clone());
            assert_ne!(full, dry);
            let mut fx = Space::new(fs, p).unwrap();
            for block in [64, 128, 256, 512, 1024] {
                fx.reset();
                let (mut l, mut r) = dry.clone();
                for (a, b) in l.chunks_mut(block).zip(r.chunks_mut(block)) {
                    fx.process(a, b).unwrap();
                }
                assert_eq!(l, full.0);
                assert_eq!(r, full.1);
            }
            p.wet_percent = 0.0;
            assert_eq!(run(p, fs, dry.0.clone(), dry.1.clone()), dry);
            p.wet_percent = 37.0;
            let mixed = run(p, fs, dry.0.clone(), dry.1.clone());
            for ((a, b), c) in dry.0.iter().zip(&full.0).zip(&mixed.0) {
                assert!((a * 0.63 + b * 0.37 - c).abs() < 1e-6);
            }
            fx.set_params(Params::default()).unwrap();
            assert_eq!(fx.set_params(p), Err(SpaceError::TransitionBusy));
            let (mut l, mut r) = dry.clone();
            fx.process(&mut l, &mut r).unwrap();
            let end = fs as usize / 50;
            assert_eq!(l[end - 1..], dry.0[end - 1..]);
            assert_eq!(r[end - 1..], dry.1[end - 1..]);
            fx.set_params(wet(e)).unwrap();
            l.fill(0.0);
            r.fill(0.0);
            fx.process(&mut l, &mut r).unwrap();
            assert!(l.iter().chain(&r).all(|&v| v == 0.0));
        }
    }
}

#[test]
fn reject_and_isolate() {
    assert!(matches!(
        Space::new(32000, Params::default()),
        Err(SpaceError::SampleRate)
    ));
    for e in EFFECTS {
        let p = wet(e);
        let mut fx = Space::new(48000, p).unwrap();
        for bad in [
            Params { rt60_s: 0.0, ..p },
            Params { rt60_s: 4.001, ..p },
            Params {
                depth: f32::NAN,
                ..p
            },
            Params { depth: 1.1, ..p },
            Params {
                wet_percent: -1.0,
                ..p
            },
            Params {
                wet_percent: 101.0,
                ..p
            },
            Params {
                modulation_hz: f32::INFINITY,
                ..p
            },
            Params {
                modulation_hz: 201.0,
                ..p
            },
        ] {
            assert_eq!(fx.set_params(bad), Err(SpaceError::Parameter));
        }
        let mut l = impulse(12000);
        let mut r = vec![0.0; 12000];
        let expected = run(p, 48000, l.clone(), r.clone());
        assert_eq!(fx.process(&mut l, &mut []), Err(SpaceError::ChannelLength));
        assert_eq!(fx.drain(&mut [], &mut r), Err(SpaceError::ChannelLength));
        assert_eq!(fx.process(&mut [], &mut []), Ok(0));
        l[1] = f32::NAN;
        r[0] = f32::NEG_INFINITY;
        r[7] = f32::INFINITY;
        fx.process(&mut l, &mut r).unwrap();
        assert_eq!(fx.invalid_samples(), 3);
        assert_eq!(l, expected.0);
        assert_eq!(r, expected.1);
        l.fill(f32::MAX);
        r.fill(-f32::MAX);
        fx.process(&mut l, &mut r).unwrap();
        assert!(l.iter().chain(&r).all(|v| v.is_finite()));
    }
}

#[test]
fn smooth_changes() {
    for fs in RATES {
        let p = Params {
            modulation_hz: 0.0,
            depth: 0.0,
            wet_percent: 0.0,
            ..wet(Phone)
        };
        let mut fx = Space::new(fs, p).unwrap();
        let dc = 10_f32.powf(-18.0 / 20.0);
        let mut l = vec![dc; fs as usize / 10];
        let mut r = l.clone();
        fx.process(&mut l, &mut r).unwrap();
        let mut last = dc;
        for (next, goal, ms) in [(wet(Phone), 0.0, 10), (Params::default(), dc, 20)] {
            fx.set_params(next).unwrap();
            l.fill(dc);
            r.fill(dc);
            fx.process(&mut l, &mut r).unwrap();
            for &v in &l {
                assert!((last - v).abs() <= 0.01);
                last = v;
            }
            let n = fs as usize * ms / 1000;
            assert!((l[n - 1] - goal).abs() < 1e-6);
            assert!((l[n / 2 - 1] - dc / 2.0).abs() < 0.001);
        }
    }
}

#[test]
fn live_decay_and_modulation() {
    for fs in RATES {
        let n = fs as usize;
        let mut unit = Space::new(fs, wet(Reverb)).unwrap();
        for rt in [4.0, 0.1] {
            unit.reset();
            unit.set_params(Params {
                rt60_s: rt,
                ..wet(Reverb)
            })
            .unwrap();
            let mut l = vec![0.0; n / 100];
            let mut r = l.clone();
            unit.process(&mut l, &mut r).unwrap();
            let mut l = impulse(5 * n);
            let mut r = vec![0.0; 5 * n];
            unit.process(&mut l, &mut r).unwrap();
            assert!((rt60(&l, &r, fs) / rt as f64 - 1.0).abs() <= 0.15);
        }
        for effect in [Robot, Tape] {
            let mut unit = Space::new(fs, wet(effect)).unwrap();
            for (hz, depth) in [(200.0, 1.0), (0.0, 0.0)] {
                unit.set_params(Params {
                    modulation_hz: hz,
                    depth,
                    ..wet(effect)
                })
                .unwrap();
                let mut l = vec![0.1; n * 2];
                let mut r = l.clone();
                unit.process(&mut l, &mut r).unwrap();
                let amp = 2.0 * magnitude(&l[n..], fs, 200.0) / fs as f64;
                if depth == 0.0 {
                    assert!(amp < 1e-6);
                } else {
                    assert!(amp > 0.09);
                }
            }
        }
    }
}

#[test]
fn ten_minute_timeline() {
    let fs = 48000;
    let mut fx = Space::new(
        fs,
        Params {
            rt60_s: 0.1,
            ..Params::preset(Stage)
        },
    )
    .unwrap();
    let total = 600 * fs as usize;
    let mut output = 0;
    let mut last = None;
    let (mut l, mut r) = ([0.0; 513], [0.0; 513]);
    for size in BLOCKS.into_iter().cycle() {
        let n = size.min(total - output);
        l.fill(0.0);
        r.fill(0.0);
        if output + n == total {
            l[n - 1] = 1.0;
        } else if output % 48000 < n {
            r[0] = 0.5;
        }
        let count = fx.process(&mut l[..n], &mut r[..n]).unwrap();
        if let Some(i) = l[..count].iter().position(|&v| v > 0.6) {
            last = Some(output + i);
        }
        output += count;
        if output == total {
            break;
        }
    }
    let tail = fx.tail_frames();
    while fx.tail_frames() > 0 {
        output += fx.drain(&mut l, &mut r).unwrap();
    }
    assert_eq!(last, Some(total - 1 + Space::LATENCY_FRAMES));
    assert!((output - tail - Space::LATENCY_FRAMES).abs_diff(total) <= 1);
    println!("10 min: {output} frames incl. {tail} tail, marker {last:?}");
}
