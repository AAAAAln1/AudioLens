//! 诊断专用输入。标记只送入录音图，物理出口同时由 Graph 清零和 WASAPI SILENT 保护。
use crate::mixer::{Bus, Input, Mixer};
use crate::record_queue::Sender;
use crate::{Fault, Result};
use std::sync::{
    atomic::{AtomicU64, AtomicUsize, Ordering::Relaxed},
    Arc,
};

pub const TONES: [u32; 4] = [317, 613, 997, 1511];

// 120 秒、每毫秒一次回调仍留有余量。超限时终止诊断，不覆盖旧样本。
const MAX_BLOCKS: usize = 131_072;

#[derive(Default)]
struct Observation {
    frame: AtomicU64,
    n: AtomicUsize,
    depth: AtomicUsize,
}

struct Measurements {
    blocks: Box<[Observation]>,
    count: AtomicUsize,
    peak: AtomicUsize,
}

impl Measurements {
    fn new() -> Self {
        Self {
            blocks: (0..MAX_BLOCKS).map(|_| Observation::default()).collect(),
            count: AtomicUsize::new(0),
            peak: AtomicUsize::new(0),
        }
    }

    // 仅在 run_with_graph 返回后读取，序列化不进入实时路径。
    fn samples(&self) -> Vec<serde_json::Value> {
        self.blocks[..self.count.load(Relaxed)]
            .iter()
            .map(|block| {
                serde_json::json!({
                    "graphFrame": block.frame.load(Relaxed).to_string(),
                    "n": block.n.load(Relaxed),
                    "depth": block.depth.load(Relaxed),
                })
            })
            .collect()
    }
}

pub(crate) struct Source {
    table: [Vec<f32>; 4],
    cursor: usize,
    sender: Sender,
    measurements: Arc<Measurements>,
}

impl Source {
    fn new(rate: u32, sender: Sender, measurements: Arc<Measurements>) -> Self {
        // 整秒周期表在开流前计算。各路标记为 -24 dBFS，左右同相。
        let table = TONES.map(|hz| {
            (0..rate)
                .map(|i| {
                    let angle =
                        std::f64::consts::TAU * f64::from(i) * f64::from(hz) / f64::from(rate);
                    (angle.sin() * 10f64.powf(-24. / 20.)) as f32
                })
                .collect()
        });
        Self {
            table,
            cursor: 0,
            sender,
            measurements,
        }
    }

    pub(crate) fn fill(&mut self, planes: &mut [[Vec<f32>; 2]; 4], n: usize) {
        for i in 0..n {
            for (table, [l, r]) in self.table.iter().zip(&mut *planes) {
                l[i] = table[self.cursor];
                r[i] = l[i];
            }
            self.cursor += 1;
            if self.cursor == self.table[0].len() {
                self.cursor = 0;
            }
        }
    }

    pub(crate) fn record(&mut self, input: [Input<'_>; 4], mixer: &Mixer) -> Result<()> {
        let index = self.measurements.count.load(Relaxed);
        let block = self.measurements.blocks.get(index).ok_or(Fault::Overload)?;
        let n = mixer.output(Bus::Record)[0].len();
        self.sender
            .mixed_block(input, mixer)
            .map_err(|_| Fault::WriteStall)?;
        // 取生产者为本块预留后的深度，避免消费者在发布后推进导致低估。
        block.frame.store(mixer.frame() - n as u64, Relaxed);
        block.n.store(n, Relaxed);
        block.depth.store(self.sender.last_depth(), Relaxed);
        self.measurements
            .peak
            .store(self.sender.high_water(), Relaxed);
        self.measurements.count.store(index + 1, Relaxed);
        Ok(())
    }
}

#[cfg(windows)]
pub fn run(
    devices: &crate::devices::Devices,
    output: &str,
    seconds: u32,
    parent: &std::path::Path,
) -> Result<serde_json::Value> {
    use crate::graph::Graph;
    use crate::lifecycle::Control;
    use crate::playback::{run_with_graph, Request};
    use crate::record_queue::Recording;
    use crate::recorder::{recover, Config, Status};
    if !(3..=120).contains(&seconds) || !parent.is_dir() {
        return Err(Fault::InvalidParam);
    }
    let mut pending = None;
    let mut capacity = 0;
    let measurements = Arc::new(Measurements::new());
    let id = "take-a1";
    let control = Control::default();
    let result = run_with_graph(
        devices,
        Request {
            output,
            input: None,
            seconds,
            monitor_confirmed: false,
            short: false,
        },
        &control,
        |g, opened, epoch| {
            let rate = opened.current.format.rate;
            *g = Graph::silence_mixer(rate)?;
            let (tx, job) = Recording::start(
                parent,
                id,
                Config {
                    rate,
                    epoch,
                    start_frame: 0,
                    latency_frames: [0, 0, 0, 0, 0, 64],
                },
            )
            .map_err(|_| Fault::WriteStall)?;
            capacity = tx.capacity();
            pending = Some(job);
            g.fixture(Source::new(rate, tx, measurements.clone()))
        },
    );
    let session = pending
        .map(|j| j.join())
        .transpose()
        .map_err(|_| Fault::WriteStall)?;
    let mut trace = result?;
    trace.source = "wasapi-silent-four-tone-fixture";
    let session = session.ok_or(Fault::Internal)?;
    let readback = recover(&parent.join(id)).map_err(|_| Fault::IncompleteSession)?;
    let complete = readback.status == Status::Complete
        && session.status == Status::Complete
        && readback.frames.to_string() == trace.frames
        && trace.error.is_none();
    let mut data = serde_json::json!({
        "trace": trace, "tones": TONES, "complete": complete, "capacity": capacity,
        "highWater": measurements.peak.load(Relaxed), "frames": readback.frames.to_string(),
    });
    data["queueBlocks"] = serde_json::Value::Array(measurements.samples());
    Ok(data)
}

impl Source {
    pub(crate) fn finish(&mut self, at: u64, success: bool) -> Result<()> {
        if success {
            self.sender.stop(at).map_err(|_| Fault::WriteStall)
        } else {
            self.sender.cancel();
            Ok(())
        }
    }
}

#[cfg(all(test, windows))]
mod tests {
    use super::*;
    use crate::{graph::Graph, lifecycle::Control, record_queue::Recording, recorder::Config};

    #[test]
    fn nonzero_fixture_is_never_exposed_to_output_buffer() {
        let parent = std::env::temp_dir().join(format!("al-zero-output-{}", std::process::id()));
        std::fs::create_dir(&parent).unwrap();
        let mut graph = Graph::silence_mixer(48000).unwrap();
        let (tx, job) = Recording::start(
            &parent,
            "take-a1",
            Config {
                rate: 48000,
                epoch: 1,
                start_frame: 0,
                latency_frames: [0, 0, 0, 0, 0, 64],
            },
        )
        .unwrap();
        let measurements = Arc::new(Measurements::new());
        graph
            .fixture(Source::new(48000, tx, measurements.clone()))
            .unwrap();
        let mut out = [1.; 960];
        graph.output(&mut out, 2, &Control::default()).unwrap();
        assert!(out.iter().all(|v| *v == 0.));
        assert!(
            graph
                .mixer()
                .unwrap()
                .bus_meter(crate::mixer::Bus::Record)
                .unwrap()
                .peak[0]
                > 0.01
        );
        graph.finish_fixture(true).unwrap();
        assert_eq!(job.join().unwrap().frames, 480);
        assert_eq!(
            measurements.samples(),
            vec![serde_json::json!({
                "graphFrame": "0", "n": 480, "depth": 480
            })]
        );
        std::fs::remove_dir_all(parent).unwrap();
    }
}
