// 判定器只读取 PCM，不使用处理器的频谱或相位。
use audiolens_live::pitch::Pitch;
use std::f64::consts::TAU;

const RATES: [u32; 3] = [44100, 48000, 96000];
const VARIABLE: &[usize] = &[1, 127, 240, 17, 480, 513];

fn vowel(rate: u32, f0: f64, f1: f64, f2: f64) -> Vec<f32> {
    let mut pcm = vec![0.; rate as usize];
    for h in 1..=40 {
        let hz = h as f64 * f0;
        let bell = |center: f64, width: f64| (-0.5 * ((hz - center) / width).powi(2)).exp();
        let amp = 0.03 + bell(f1, 95.) + 0.8 * bell(f2, 130.) + 0.35 * bell(3200., 160.);
        for (i, x) in pcm.iter_mut().enumerate() {
            let phase = TAU * hz * i as f64 / rate as f64 + 0.37 * (h * h) as f64;
            *x += (0.06 * amp * phase.sin()) as f32;
        }
    }
    pcm
}

fn render(rate: u32, input: &[f32], semis: f32, formant: f32, blocks: &[usize]) -> Vec<f32> {
    let mut dsp = Pitch::new(rate).unwrap();
    assert!(dsp.configure(semis, formant));
    let delay = dsp.latency_frames();
    let mut pcm = input.to_vec();
    pcm.resize(input.len() + delay + dsp.tail_frames(), 0.);
    let mut at = 0;
    for &n in blocks.iter().cycle() {
        let end = (at + n).min(pcm.len());
        dsp.process(&mut pcm[at..end]);
        at = end;
        if at == pcm.len() {
            break;
        }
    }
    assert!(pcm[..delay].iter().all(|x| *x == 0.));
    assert!(pcm.iter().all(|x| x.is_finite()));
    pcm[delay..delay + input.len()].to_vec()
}

fn vertex(l: f64, m: f64, r: f64) -> f64 {
    (0.5 * (l - r) / (l - 2. * m + r)).clamp(-0.5, 0.5)
}

// 从 35–550 Hz 全区间搜索归一化自相关的首个强峰，不传入期望音高。
fn f0_hz(pcm: &[f32], rate: u32) -> f64 {
    let stride = rate as usize / 12000;
    let fs = rate as f64;
    let x: Vec<_> = pcm.iter().map(|v| *v as f64).collect();
    let mut ac = vec![0.; (fs / 35.) as usize + 2];
    let width = x.len() - ac.len();
    for (lag, value) in ac.iter_mut().enumerate() {
        let (mut dot, mut norm) = (0., 0.);
        for (&a, &b) in x[..width].iter().zip(&x[lag..]).step_by(stride) {
            dot += a * b;
            norm += a * a + b * b;
        }
        *value = 2. * dot / norm;
    }
    let peaks: Vec<_> = ((fs / 550.) as usize..ac.len() - 1)
        .filter(|&i| ac[i] > ac[i - 1] && ac[i] >= ac[i + 1])
        .collect();
    let best = peaks.iter().map(|&i| ac[i]).fold(0., f64::max);
    assert!(best > 0.6, "周期性不足 {best}");
    let i = *peaks.iter().find(|&&i| ac[i] >= 0.9 * best).unwrap();
    fs / (i as f64 + vertex(ac[i - 1], ac[i], ac[i + 1]))
}

fn voiced_frames(pcm: &[f32], rate: u32) -> [f64; 8] {
    let width = rate as usize / 10;
    std::array::from_fn(|i| f0_hz(&pcm[(i + 1) * width..(i + 2) * width], rate))
}

fn median(mut values: [f64; 8]) -> f64 {
    values.sort_by(f64::total_cmp);
    (values[3] + values[4]) * 0.5
}

// 独立正交投影，取前两个主要共振区中的局部极大值，用对数幅值插值。
fn formants(pcm: &[f32], rate: u32, f0: f64, split: f64) -> [f64; 2] {
    let x = &pcm[pcm.len() / 4..pcm.len() * 3 / 4];
    let amps: Vec<_> = (0..=(3000. / f0) as usize)
        .map(|h| {
            let (mut re, mut im) = (0., 0.);
            for (i, &v) in x.iter().enumerate() {
                let t = TAU * i as f64;
                let w = 1. - (t / x.len() as f64).cos();
                let (s, c) = (t * h as f64 * f0 / rate as f64).sin_cos();
                re += w * v as f64 * c;
                im += w * v as f64 * s;
            }
            re.hypot(im).ln()
        })
        .collect();
    [(200., split), (split, 2850.)].map(|(lo, hi)| {
        let i = (1..amps.len() - 1)
            .filter(|&i| {
                (lo..hi).contains(&(i as f64 * f0))
                    && amps[i] > amps[i - 1]
                    && amps[i] >= amps[i + 1]
            })
            .max_by(|&i, &j| amps[i].total_cmp(&amps[j]))
            .expect("缺失共振峰");
        f0 * (i as f64 + vertex(amps[i - 1], amps[i], amps[i + 1]))
    })
}

#[test]
fn t03_vowels() {
    for rate in RATES {
        for (base, first, second) in [
            (101., 690., 1530.),
            (137., 520., 1990.),
            (183., 780., 1630.),
        ] {
            let input = vowel(rate, base, first, second);
            let original = voiced_frames(&input, rate);
            let fundamental = median(original);
            let split = (first + second) / 2.;
            let reference = formants(&input, rate, fundamental, split);
            assert!((fundamental - base).abs() < 0.5);
            for (hz, target) in reference.into_iter().zip([first, second]) {
                assert!((hz / target - 1.).abs() <= 0.03);
            }
            for (s, f) in [
                (-12., 1.),
                (-4., 1.),
                (4., 1.),
                (12., 1.),
                (4., 0.9),
                (0., 0.75),
                (0., 0.9),
                (0., 1.15),
                (0., 1.35),
            ] {
                let out = render(rate, &input, s, f, VARIABLE);
                let shifted = voiced_frames(&out, rate);
                let hz = median(shifted);
                let cents = median(std::array::from_fn(|i| {
                    (1200. * (shifted[i] / original[i]).log2() - 100. * s as f64).abs()
                }));
                println!("{rate} in={fundamental:.3} s={s} f={f} F0={hz:.3} cents={cents:.3}");
                assert!(cents <= if s == 0. { 20. } else { 25. });
                if s == 0. || (s == 4. && f == 0.9) {
                    let measured = formants(&out, rate, hz, split * f as f64);
                    for (i, (&value, from)) in measured.iter().zip(reference).enumerate() {
                        let error = (value / (from * f as f64) - 1.).abs();
                        println!(
                            "F{} {from:.2} -> {value:.2} error={:.3}%",
                            i + 1,
                            error * 100.
                        );
                        assert!(error <= 0.08);
                    }
                }
            }
        }
    }
}

#[test]
fn partitions_and_default() {
    for rate in RATES {
        let x = vowel(rate, 126., 610., 1410.);
        assert_eq!(x, render(rate, &x, 0., 1., VARIABLE));
        let expected = render(rate, &x, 4., 0.9, VARIABLE);
        for n in [64, 128, 256, 512, 1024] {
            assert!(expected == render(rate, &x, 4., 0.9, &[n]));
        }
    }
}

#[test]
fn controls_and_isolation() {
    assert!(Pitch::new(8000).is_none());
    let mut p = Pitch::new(48000).unwrap();
    for (s, f) in [
        (12.1, 1.),
        (-12.1, 1.),
        (0., 0.74),
        (0., 1.36),
        (f32::NAN, 1.),
        (0., f32::INFINITY),
    ] {
        assert!(!p.configure(s, f));
    }
    let mut x = [0.; 8192];
    x[..4].copy_from_slice(&[f32::NAN, f32::INFINITY, f32::MAX, 1.]);
    p.process(&mut x);
    assert_eq!(p.invalid_samples(), 3);
    assert_eq!(x[3 + p.latency_frames()], 1.);
    for (s, f) in [(12., 0.75), (-12., 1.35), (0., 1.)] {
        assert!(p.configure(s, f));
        x.fill(0.125);
        p.process(&mut x);
        assert!(x.iter().all(|v| v.is_finite()));
    }
    p.reset();
    assert_eq!(p.invalid_samples(), 0);
    x.fill(0.);
    p.process(&mut x);
    assert!(x.iter().all(|v| *v == 0.));
}

#[test]
fn t03_ten_minutes() {
    // 每秒实际送入有声元音，在首尾静音间隔中插入冲激，直接定位输出峰值。
    for rate in RATES {
        let mut p = Pitch::new(rate).unwrap();
        assert!(p.configure(4., 0.9));
        let fs = rate as usize;
        let delay = p.latency_frames();
        let mut source = vowel(rate, 127., 670., 1510.);
        source[..fs / 6].fill(0.);
        source[fs * 5 / 6..].fill(0.);
        let mut buf = source.clone();
        let mut blocks = VARIABLE.iter().cycle();
        let mut markers = Vec::new();
        let mut frames = 0;
        for sec in 0..600 {
            buf.copy_from_slice(&source);
            let marker = if sec == 599 { fs - fs / 10 } else { fs / 20 };
            buf[marker] = 0.95;
            let mut pos = 0;
            while pos < fs {
                let end = (pos + blocks.next().unwrap()).min(fs);
                p.process(&mut buf[pos..end]);
                frames += end - pos;
                pos = end;
            }
            let start = marker + delay / 2;
            let region = &buf[start..start + delay];
            let (idx, peak) = region
                .iter()
                .enumerate()
                .max_by(|a, b| a.1.abs().total_cmp(&b.1.abs()))
                .unwrap();
            assert!(peak.abs() > 0.25, "{rate} sec={sec} peak={peak}");
            let observed = start + idx;
            assert!(
                observed.abs_diff(marker + delay) <= 1,
                "{rate} sec={sec} observed={observed}"
            );
            markers.push((sec * fs + marker, sec * fs + observed));
            assert!(buf.iter().all(|v| v.is_finite()));
            assert!(buf[fs / 3..fs * 2 / 3].iter().any(|x| x.abs() > 0.01));
        }
        let tail = p.tail_frames();
        buf.fill(0.);
        p.process(&mut buf[..delay + tail]);
        frames += delay + tail;
        let (a, b) = markers[0];
        let (c, d) = markers[599];
        let drift = (d - b).abs_diff(c - a);
        println!(
            "{rate} frames={} delay={delay} markers={} drift={drift}",
            frames - delay - tail,
            markers.len()
        );
        assert!(drift <= 1);
        assert_eq!(frames - delay - tail, 600 * fs);
    }
}
