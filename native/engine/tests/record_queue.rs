use audiolens_engine::{
    lifecycle::Control,
    mixer::{Input, Mixer, Scene},
    record_queue::Recording,
    recorder::{recover, Config, Failure, Status},
};
use std::fs;
use std::path::PathBuf;
use std::sync::atomic::{AtomicUsize, Ordering};

struct Scratch(PathBuf);
impl Drop for Scratch {
    fn drop(&mut self) {
        fs::remove_dir_all(&self.0).unwrap();
    }
}

fn scratch() -> Scratch {
    static NEXT: AtomicUsize = AtomicUsize::new(0);
    let dir = std::env::temp_dir().join(format!(
        "al-mix-rec-{}-{}",
        std::process::id(),
        NEXT.fetch_add(1, Ordering::Relaxed)
    ));
    fs::create_dir(&dir).unwrap();
    Scratch(dir)
}
fn config(rate: u32) -> Config {
    Config {
        rate,
        epoch: 1,
        start_frame: 0,
        latency_frames: [0, 0, 0, 0, 0, 64],
    }
}

#[test]
fn mixed_inputs_round_trip_with_real_pause_and_clock() {
    let root = scratch();
    let scene = Scene {
        channels: std::array::from_fn(|_| Some(Default::default())),
        ..Default::default()
    };
    for rate in [44100, 48000, 96000] {
        let id = format!("take-{rate}");
        let mut mixer = Mixer::new(&scene.prepare(rate).unwrap()).unwrap();
        let (mut tx, job) = Recording::start(&root.0, &id, config(rate)).unwrap();
        assert!(tx.capacity() >= rate as usize * 2);
        let data: [Vec<f32>; 4] = std::array::from_fn(|i| vec![0.03125 * (i as f32 + 1.); 513]);
        let mut total = 0;
        for i in 0..100 {
            if i == 40 || i == 50 {
                tx.set_paused(mixer.frame(), i == 40).unwrap();
            }
            let n = [1, 127, 240, 17, 480, 513][i % 6];
            let inputs = std::array::from_fn(|c| Input::Mono(&data[c][..n]));
            mixer.process(inputs, n, &Control::default()).unwrap();
            tx.mixed_block(inputs, &mixer).unwrap();
            if !(40..50).contains(&i) {
                total += n as u64;
            }
        }
        tx.stop(mixer.frame()).unwrap();
        assert!(tx.high_water() > 0);
        let session = job.join().unwrap();
        assert_eq!(session.status, Status::Complete);
        assert_eq!(session.frames, total);
        let dir = root.0.join(id);
        let session = recover(&dir).unwrap();
        assert_eq!(session.source_end, mixer.frame());
        for (i, t) in session.tracks.iter().enumerate() {
            assert_eq!(t.frame_count, total);
            assert_eq!(t.segments.len(), 2);
            let bytes = fs::read(t.segment_path(&dir, 0)).unwrap();
            let last = f32::from_le_bytes(bytes[bytes.len() - 4..].try_into().unwrap());
            assert_eq!(last, [1., 2., 3., 4., 1., 10.][i] * 0.03125);
        }
    }
}

#[test]
fn committed_prefix_and_precise_discontinuity_survive_failure() {
    let root = scratch();
    for (i, (reason, gap)) in [
        (Failure::Cancelled, 0),
        (Failure::Discontinuity, 97),
        (Failure::InvalidPcm, 127),
    ]
    .into_iter()
    .enumerate()
    {
        let id = format!("take-{i}");
        let (mut tx, job) = Recording::start(&root.0, &id, config(48000)).unwrap();
        let samples = [0.1; 127];
        tx.push(0, [[&samples; 2]; 6]).unwrap();
        match i {
            0 => drop(tx),
            1 => assert_eq!(tx.push(224, [[&samples; 2]; 6]), Err(reason)),
            _ => assert_eq!(tx.push(127, [[&[f32::NAN; 127]; 2]; 6]), Err(reason)),
        }
        assert_eq!(job.join().unwrap().status, Status::Incomplete);
        let session = recover(&root.0.join(id)).unwrap();
        assert_eq!(session.frames, 127);
        assert_eq!(session.source_end, 127);
        assert_eq!(session.failure, Some(reason));
        assert_eq!(session.missing_frames, gap);
    }
}
