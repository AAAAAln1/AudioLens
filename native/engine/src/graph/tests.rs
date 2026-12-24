use super::*;

#[test]
fn different_buffer_sizes_stereo_and_stop() {
    for rate in [44100, 48000, 96000] {
        for frames in [1, 127, 240, 513, CAP + 17] {
            let mut g = Graph::new(rate, Some((rate, 128))).unwrap();
            let control = Control::default();
            let mut out = vec![0.; frames * 2];
            let count = frames + 128 + TAPS / 2;
            let data: Vec<_> = (0..count)
                .flat_map(|i| [i as f32 / 10000., -0.125])
                .collect();
            g.push(Some(&data), 2, count).unwrap();
            g.output(&mut out, 2, &control).unwrap();
            assert_eq!(g.frame(), frames as u64);
            for i in 32..frames {
                assert_eq!(out[2 * i], data[2 * (i - 32)]);
                assert_eq!(out[2 * i + 1], -0.125);
            }
            control.emergency();
            g.push(None, 2, frames).unwrap();
            g.output(&mut out, 2, &control).unwrap();
            assert!(out.iter().all(|v| *v == 0.));
        }
    }
}

#[test]
fn no_implicit_capture_and_no_silent_buffer_loss() {
    assert!(Graph::new(8000, None).is_err());
    let mut g = Graph::new(48000, None).unwrap();
    assert_eq!(g.push(None, 1, 10), Err(Fault::PermissionDenied));
    let control = Control::default();
    let mut g = Graph::new(48000, Some((48000, 32))).unwrap();
    let mut out = [1.; 64];
    g.output(&mut out, 1, &control).unwrap();
    assert_eq!(g.counters().startup_frames, 64);
    assert_eq!(g.push(None, 1, 99999), Err(Fault::Overload));
    assert_eq!(g.counters().overflows, 1);
    assert_eq!(g.push(Some(&[0.; 3]), 2, 2), Err(Fault::InvalidParam));
    g.push(None, 2, 112).unwrap();
    g.output(&mut out, 1, &control).unwrap();
    assert_eq!(g.output(&mut out, 1, &control), Err(Fault::Overload));
    assert_eq!(g.counters().underflows, 1);
    assert_eq!(out, [0.; 64]);
}
