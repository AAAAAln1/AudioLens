use super::*;
use crate::{
    graph::Graph,
    lifecycle::Control,
    media_decode::Decoder,
    mixer::{Tap, LATENCY_FRAMES},
};
use std::{
    path::Path,
    thread,
    time::{Duration, Instant},
};

fn path(name: &str) -> PathBuf {
    Path::new(env!("CARGO_MANIFEST_DIR"))
        .parent()
        .unwrap()
        .parent()
        .unwrap()
        .join(name)
}

fn ready(player: &mut Player, action: Action, file: Option<PathBuf>) {
    let start = Instant::now();
    loop {
        match player.prepare(action, file.clone()) {
            Ok(()) => break,
            Err(Fault::DeviceBusy) if start.elapsed().as_secs() < 2 => thread::yield_now(),
            other => panic!("预读失败 {other:?}"),
        }
    }
    while !player.prepared().unwrap() {
        assert!(start.elapsed().as_secs() < 20);
        thread::sleep(Duration::from_millis(2));
    }
    player.submit(action).unwrap();
}

#[test]
fn driver_boundaries_pause_seek_loop_and_unload() {
    let mut graph = Graph::silence_mixer(48000).unwrap();
    let mut player = graph.media(false).unwrap();
    let control = Control::default();
    let file = path("tests/fixtures/input/classroom.wav");
    let mut decoder = Decoder::open(&file, 48000).unwrap();
    let mut pcm = vec![[0.; 2]; decoder.duration() as usize];
    let mut i = 0;
    while i < pcm.len() {
        let n = decoder.read(&mut pcm[i..]).unwrap();
        assert_ne!(n, 0);
        i += n;
    }
    let mut out = [0.; 1026];
    graph.output(&mut out, 2, &control).unwrap();
    assert_eq!(out, [0.; 1026]);
    ready(&mut player, Action::Load { demo: false }, Some(file));
    graph.render_pending(&mut out, 2, &control).unwrap();
    assert!(player.poll().unwrap().is_none() && player.current().empty());
    graph.submitted();
    let start = player.poll().unwrap().unwrap();
    assert_eq!((start.applied, start.position, start.version), (513, 0, 1));
    assert_eq!(player.current().position, 513);
    assert!(out.iter().any(|v| v.abs() > 1e-6));
    let check = |g: &Graph, at: usize| {
        let [l, r] = g.mixer().unwrap().tap(0, Tap::Input).unwrap();
        for (i, (&a, &b)) in l.iter().zip(r).enumerate() {
            assert_eq!([a, b], pcm[(at + i) % pcm.len()]);
        }
    };
    check(&graph, 0);
    player.submit(Action::Pause).unwrap();
    graph.output(&mut out, 2, &control).unwrap();
    assert_eq!(player.poll().unwrap().unwrap().position, 513);
    assert!(out[2 * LATENCY_FRAMES..].iter().all(|&v| v == 0.));
    graph.output(&mut out, 2, &control).unwrap();
    assert_eq!(out, [0.; 1026]);
    assert_eq!(player.submit(Action::Pause), Err(Fault::RevisionConflict));
    player.submit(Action::Play).unwrap();
    graph.output(&mut out, 2, &control).unwrap();
    assert_eq!(player.poll().unwrap().unwrap().position, 513);
    check(&graph, 513);
    player.submit(Action::Loop(true)).unwrap();
    graph.output(&mut out, 2, &control).unwrap();
    assert!(player.poll().unwrap().unwrap().looping);
    let offset = pcm.len() - 127;
    ready(&mut player, Action::Seek(offset as u64), None);
    graph.output(&mut out, 2, &control).unwrap();
    assert_eq!(player.poll().unwrap().unwrap().position, offset as u64);
    assert_eq!(
        (player.current().cycle, player.current().position),
        (1, 386)
    );
    check(&graph, offset);
    player.submit(Action::Unload).unwrap();
    graph.output(&mut out, 2, &control).unwrap();
    assert!(player.poll().unwrap().unwrap().empty());
    assert_eq!(out, [0.; 1026]);
}

#[test]
fn emergency_can_reject_prepared_load_before_driver_submission() {
    let mut graph = Graph::silence_mixer(48000).unwrap();
    let mut player = graph.media(false).unwrap();
    let control = Control::default();
    ready(
        &mut player,
        Action::Load { demo: true },
        Some(path("public/samples/audiolens-promo.mp4")),
    );
    let mut out = vec![1.; 4226];
    control.emergency();
    graph.output(&mut out, 2, &control).unwrap();
    assert_eq!(player.poll(), Err(Fault::RevisionConflict));
    assert_eq!(player.current(), Position::default());
    assert!(out.iter().all(|&v| v == 0.));
}
