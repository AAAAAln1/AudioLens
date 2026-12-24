use audiolens_engine::{
    console::Console,
    graph::Graph,
    lifecycle::Control,
    mixer::{Bus, Tap},
    transaction::{Command, CommandArgs, Edit, TransactionReceipt},
    Fault,
};

fn transaction(edits: &[(&str, f64)]) -> Command {
    Command {
        version: 1,
        session_id: "session".into(),
        epoch: 5,
        base_revision: 0,
        request_id: "main-1".into(),
        operation: "applyTransaction".into(),
        args: CommandArgs {
            edits: edits
                .iter()
                .map(|&(id, value)| Edit {
                    channel_id: "main".into(),
                    param: id.into(),
                    value,
                })
                .collect(),
        },
    }
}

#[test]
fn mono_bridge_wraps_and_tracks_two_sample_rates() {
    for (source, output) in [(44100, 48000), (96000, 44100)] {
        let mut graph = Graph::new(output, Some((source, source / 100))).unwrap();
        let control = Control::default();
        let frames = (source / 100) as usize;
        let mut out = vec![0.; (output / 100 * 2) as usize];
        let input = vec![0.25; frames];
        graph.push(Some(&input), 1, frames).unwrap();
        graph.push(None, 1, 16).unwrap();
        for cycle in 0..100 {
            graph.push(Some(&input), 1, frames).unwrap();
            graph.output(&mut out, 2, &control).unwrap();
            if cycle > 1 {
                for pair in out.chunks_exact(2) {
                    assert_eq!(pair[0], pair[1]);
                    assert!((pair[0] - 0.25 * std::f32::consts::FRAC_1_SQRT_2).abs() < 1e-5);
                }
            }
        }
        assert_eq!(graph.frame(), output as u64);
        assert_eq!(graph.counters().startup_frames, 0);
        assert_eq!(graph.counters().underflows, 0);
        assert!(graph.counters().ppm.abs() <= 500.);
    }
}

#[test]
fn four_ports_have_separate_levels_and_the_monitor_starts_muted() {
    for rate in [44100, 48000, 96000] {
        let mut graph = Graph::mixed(rate, [Some((rate, 64)); 4]).unwrap();
        let control = Control::default();
        for ch in 0..4 {
            let x = (1 << ch) as f32 / 64.;
            graph
                .push_channel(ch, Some(&[x; 2 * (2113 + 80)]), 2, 2113 + 80)
                .unwrap();
        }
        let mut out = vec![9.; 2 * 2113];
        graph.output(&mut out, 2, &control).unwrap();
        assert!(out[..128].iter().all(|x| *x == 0.));
        assert!(out[128..].iter().all(|x| *x == 15. / 64.));
        let mix = graph.mixer().unwrap();
        for (ch, port) in graph.port_counters().iter().enumerate() {
            assert_eq!(port.input_frames, 2193);
            assert_eq!(port.underflows + port.overflows, 0);
            assert_eq!(
                mix.meter(ch, Tap::Input).unwrap().peak,
                [(1 << ch) as f32 / 64.; 2]
            );
        }
        assert_eq!(mix.bus_meter(Bus::Monitor).unwrap().peak, [0.; 2]);
        assert_eq!(mix.bus_meter(Bus::Record).unwrap().peak, [15. / 64.; 2]);
        assert_eq!(graph.frame(), 2113);
    }
}

#[test]
fn first_transaction_can_route_the_program_without_changing_the_record_bus() {
    let mut graph = Graph::mixed(48000, [Some((48000, 64)), None, None, None]).unwrap();
    let mut console = graph.connect("session", 5).unwrap();
    for key in [
        "send0", "send1", "send2", "pre", "auto", "duck", "side", "solo",
    ] {
        assert!(!Console::supports(key));
        assert!(console.enabled(key));
    }
    for bad in ["future", "p8.q", "p00.hz", "g10.10", "g31.31", "send3"] {
        assert!(!Console::supports(bad));
        assert!(!console.enabled(bad));
    }
    assert_eq!(
        console.submit(transaction(&[("side", 1.), ("duck", 1.)])),
        Err(Fault::RouteCycle)
    );
    assert_eq!(console.revision(), 0);
    let tx = transaction(&[("send0", 0.), ("send2", 50.), ("pre", 1.), ("level", -12.)]);
    assert!(matches!(
        console.submit(tx.clone()).unwrap(),
        TransactionReceipt::Accepted(_)
    ));
    assert!(console.poll().unwrap().is_none());
    graph
        .push(Some(&[0.125; 2 * (513 + 80)]), 2, 513 + 80)
        .unwrap();
    graph
        .output(&mut [0.; 1026], 2, &Control::default())
        .unwrap();
    let mix = graph.mixer().unwrap();
    assert_eq!(mix.bus_meter(Bus::Program).unwrap().peak, [0.; 2]);
    assert_eq!(mix.bus_meter(Bus::Record).unwrap().peak, [0.0625; 2]);
    let receipt = console.poll().unwrap().unwrap();
    assert_eq!(receipt.applied_frame, "0");
    assert_eq!(receipt.revision, 1);
    assert_eq!(
        console.submit(tx).unwrap(),
        TransactionReceipt::Applied(receipt)
    );
}

#[test]
fn silent_host_advances_all_strips_without_permitting_capture() {
    let mut graph = Graph::silence_mixer(48000).unwrap();
    let control = Control::default();
    for ch in 0..4 {
        assert_eq!(
            graph.push_channel(ch, None, 2, 1),
            Err(Fault::PermissionDenied)
        );
    }
    assert_eq!(graph.push_channel(4, None, 2, 1), Err(Fault::InvalidParam));
    for n in [1, 127, 240, 17, 480, 513] {
        let mut out = vec![1.; n];
        graph.output(&mut out, 1, &control).unwrap();
        assert!(out.iter().all(|x| *x == 0.));
        for ch in 0..4 {
            assert_eq!(
                graph.mixer().unwrap().tap(ch, Tap::Input).unwrap()[0].len(),
                n
            );
        }
    }
    assert_eq!(graph.frame(), 1378);
    control.emergency();
    graph.output(&mut [0.; 128], 2, &control).unwrap();
    for bus in [Bus::Program, Bus::Monitor, Bus::Record] {
        assert_eq!(graph.mixer().unwrap().bus_meter(bus).unwrap().peak, [0.; 2]);
    }
}
