//! 单写者按同一块发布三组线性读数。控制线程遇到跨块读取时返回缺测，实时侧不等待。
use crate::graph::Graph;
use crate::mixer::{Bus, Tap};
use std::sync::atomic::{AtomicU64, Ordering::SeqCst};

#[derive(Default)]
pub(super) struct Levels {
    version: AtomicU64,
    data: [[AtomicU64; 4]; 3],
}

impl Levels {
    pub(super) fn publish(&self, graph: &Graph) {
        let Some(mixer) = graph.mixer() else { return };
        let (Some(before), Some(after), Some(output)) = (
            mixer.meter(0, Tap::Input),
            mixer.meter(0, Tap::Processed),
            mixer.bus_meter(Bus::Program),
        ) else {
            return;
        };
        self.version.fetch_add(1, SeqCst);
        for (row, m) in self.data.iter().zip([before, after, output]) {
            for (cell, v) in row.iter().zip([
                m.rms[0],
                m.rms[1],
                f64::from(m.peak[0]),
                f64::from(m.peak[1]),
            ]) {
                cell.store(v.to_bits(), SeqCst);
            }
        }
        self.version.fetch_add(1, SeqCst);
    }

    pub(super) fn read(&self) -> Option<[[f64; 4]; 3]> {
        let v = self.version.load(SeqCst);
        if v == 0 || v & 1 != 0 {
            return None;
        }
        let data = std::array::from_fn(|r| {
            std::array::from_fn(|c| f64::from_bits(self.data[r][c].load(SeqCst)))
        });
        (self.version.load(SeqCst) == v).then_some(data)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::lifecycle::Control;

    #[test]
    fn no_reading_before_capture_then_separate_stereo_levels_and_emergency() {
        let data = Levels::default();
        let control = Control::default();
        let mut graph = Graph::mixed(48000, [Some((48000, 128)), None, None, None]).unwrap();
        let mut out = [0.; 256];
        graph.output(&mut out, 2, &control).unwrap();
        data.publish(&graph);
        assert_eq!(data.read(), None);
        let signal: Vec<_> = [0.125, -0.0625].into_iter().cycle().take(544).collect();
        graph.push(Some(&signal), 2, 272).unwrap();
        graph.output(&mut out, 2, &control).unwrap();
        data.publish(&graph);
        let [before, after, output] = data.read().unwrap();
        assert_eq!(before, [0.125, 0.0625, 0.125, 0.0625]);
        assert_eq!(before, after);
        assert!(output[0] > output[1] && output[1] > 0.);
        assert_eq!(output[2], 0.125);
        assert_eq!(output[3], 0.0625);
        control.emergency();
        graph.push(Some(&signal[..256]), 2, 128).unwrap();
        graph.output(&mut out, 2, &control).unwrap();
        data.publish(&graph);
        assert_eq!(data.read().unwrap()[2], [0.; 4]);
        assert_eq!(out, [0.; 256]);
        data.version.fetch_add(1, SeqCst);
        assert!(data.read().is_none());
    }
}
