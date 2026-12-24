//! 单个图版本同时只接受一个待提交事务。双向单槽以 Release/Acquire 发布整批数据。
use crate::channel_slot::ChannelSlot;
use crate::mixer::{Channel, Mixer};
use crate::transaction::{defaults, AppliedReceipt, Command, TransactionReceipt, TransactionStore};
use crate::{Fault, Result};
use audiolens_live::Kernel;
use std::collections::BTreeMap;
use std::sync::atomic::{AtomicBool, AtomicU64, AtomicUsize, Ordering::*};
use std::sync::Arc;

const EMPTY: usize = 0;
const READY: usize = 1;
const APPLIED: usize = 2;

struct Slot {
    state: AtomicUsize,
    closed: AtomicBool,
    rate: u32,
    mixed: bool,
    channel: ChannelSlot,
    frame: AtomicU64,
}

pub struct Console {
    slot: Arc<Slot>,
    store: TransactionStore,
    pending: Option<String>,
}

pub(crate) struct Receiver {
    slot: Arc<Slot>,
    started_at: Option<u64>,
}

pub(crate) fn pair(
    session: &str,
    epoch: u64,
    rate: u32,
    mixed: bool,
) -> Result<(Console, Receiver)> {
    let store = TransactionStore::with_audio_config(session, epoch, "main", rate, defaults()?)?;
    let slot = Arc::new(Slot {
        state: AtomicUsize::new(EMPTY),
        closed: AtomicBool::new(false),
        rate,
        mixed,
        channel: ChannelSlot::default(),
        frame: AtomicU64::new(0),
    });
    let console = Console {
        slot: slot.clone(),
        store,
        pending: None,
    };
    Ok((
        console,
        Receiver {
            slot,
            started_at: None,
        },
    ))
}

impl Console {
    pub fn supports(id: &str) -> bool {
        // 字典扩展时，未接入的参数保持不可写。分段索引必须是规范十进制。
        let band = |prefix: &str, end: u8| {
            id.strip_prefix(prefix)
                .is_some_and(|s| s.parse::<u8>().is_ok_and(|i| i < end && i.to_string() == s))
        };
        matches!(
            id,
            "input.gainDb"
                | "level"
                | "pan"
                | "mute"
                | "bypass"
                | "speech"
                | "bass"
                | "treble"
                | "width"
                | "hpfOn"
                | "hpf"
                | "gateOn"
                | "gate"
                | "noise"
                | "essOn"
                | "ess"
                | "compOn"
                | "threshold"
                | "ratio"
                | "attack"
                | "release"
                | "makeup"
                | "graphic31"
                | "eqOff"
                | "peOff"
        ) || band("g10.", 10)
            || band("g31.", 31)
            || id.split_once('.').is_some_and(|(name, field)| {
                matches!(name.as_bytes(), [b'p', b'0'..=b'7'])
                    && matches!(field, "on" | "type" | "hz" | "q" | "db")
            })
    }

    pub fn enabled(&self, id: &str) -> bool {
        supported(id, self.slot.mixed) && self.values().contains_key(id)
    }

    pub fn pending(&self) -> bool {
        self.pending.is_some()
    }

    pub fn revision(&self) -> u64 {
        self.store.revision()
    }

    pub fn values(&self) -> &BTreeMap<String, f64> {
        self.store.values()
    }

    pub fn submit(&mut self, command: Command) -> Result<TransactionReceipt> {
        let slot = &self.slot;
        if slot.closed.load(Acquire) {
            return Err(Fault::DeviceLost);
        }
        let mut staged = false;
        let receipt = self.store.prepare_with(command, |values, edits| {
            if slot.state.load(Acquire) != EMPTY {
                return Err(Fault::RevisionConflict);
            }
            if edits.keys().any(|id| !supported(id, slot.mixed)) {
                return Err(Fault::Unsupported);
            }
            slot.channel.put(&Channel::prepare(values, slot.rate)?);
            staged = true;
            Ok(())
        })?;
        if staged {
            let TransactionReceipt::Accepted(accepted) = &receipt else {
                return Err(Fault::Internal);
            };
            self.pending = Some(accepted.request_id.clone());
            slot.state.store(READY, Release);
        }
        Ok(receipt)
    }

    /// 仅控制线程在收到驱动提交确认后生成字符串和历史记录。
    pub fn poll(&mut self) -> Result<Option<AppliedReceipt>> {
        let closed = self.slot.closed.load(Acquire);
        if self.slot.state.load(Acquire) != APPLIED {
            return if closed && self.pending.is_some() {
                Err(Fault::DeviceLost)
            } else {
                Ok(None)
            };
        }
        let id = self.pending.as_deref().ok_or(Fault::Internal)?;
        let receipt = self
            .store
            .apply_audio_block(id, self.slot.frame.load(Relaxed))?;
        self.pending = None;
        self.slot.state.store(EMPTY, Release);
        Ok(Some(receipt))
    }
}

fn supported(id: &str, mixed: bool) -> bool {
    Console::supports(id)
        || (mixed
            && matches!(
                id,
                "auto"
                    | "target"
                    | "pre"
                    | "solo"
                    | "side"
                    | "duck"
                    | "hold"
                    | "duckThreshold"
                    | "duckDepth"
                    | "duckAttack"
                    | "duckRelease"
                    | "send0"
                    | "send1"
                    | "send2"
            ))
}

impl Receiver {
    pub(crate) fn applying(&self) -> bool {
        self.started_at.is_some()
    }
    pub(crate) fn begin_mix(&mut self, mixer: &mut Mixer) -> Result<()> {
        if self.started_at.is_none() && self.slot.state.load(Acquire) == READY {
            mixer.apply_main(self.slot.channel.take())?;
            self.started_at = Some(mixer.frame());
        }
        Ok(())
    }

    pub(crate) fn begin(&mut self, kernel: &mut Kernel) -> Result<()> {
        if self.started_at.is_some() || self.slot.state.load(Acquire) != READY {
            return Ok(());
        }
        let slot = &self.slot;
        let c = slot.channel.take();
        for (i, row) in c.sections[..c.count].iter().enumerate() {
            if !kernel.filters.stage(i, *row) {
                return Err(Fault::Internal);
            }
        }
        let [gain, level, width, pan] = c.strip;
        let flags = u32::from(c.muted) | (u32::from(c.bypass) << 1);
        let length = if kernel.frame == 0 {
            0
        } else {
            slot.rate as usize / 50
        };
        if !kernel.voice.configure(c.dynamics)
            || !kernel.configure(gain, level, width, pan, flags)
            || !kernel.filters.commit(c.count, length)
        {
            return Err(Fault::Internal);
        }
        self.started_at = Some(kernel.frame);
        Ok(())
    }

    pub(crate) fn submitted(&mut self) {
        if let Some(frame) = self.started_at.take() {
            self.slot.frame.store(frame, Relaxed);
            self.slot.state.store(APPLIED, Release);
        }
    }
}

impl Drop for Receiver {
    fn drop(&mut self) {
        self.slot.closed.store(true, Release);
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{
        graph::Graph,
        lifecycle::Control,
        transaction::{CommandArgs, Edit},
    };

    fn command(id: &str, rev: u64, key: &str, value: f64) -> Command {
        Command {
            version: 1,
            request_id: id.into(),
            session_id: "test".into(),
            epoch: 1,
            base_revision: rev,
            operation: "applyTransaction".into(),
            args: CommandArgs {
                edits: vec![Edit {
                    channel_id: "main".into(),
                    param: key.into(),
                    value,
                }],
            },
        }
    }

    #[test]
    fn only_driver_commit_publishes_the_first_processed_frame() {
        let mut g = Graph::new(48000, Some((48000, 64))).unwrap();
        let mut controls = g.connect("test", 1).unwrap();
        assert!(g.connect("test", 1).is_err());
        let c = Control::default();
        let mut out = [0.; 2 * 513];
        let input = [0.2; 2 * (513 + 80)];
        g.push(Some(&input), 2, 593).unwrap();
        g.output(&mut out, 2, &c).unwrap();
        let cmd = command("one", 0, "input.gainDb", -6.);
        let ack = controls.submit(cmd.clone()).unwrap();
        assert!(matches!(ack, TransactionReceipt::Accepted(_)));
        assert_eq!(controls.submit(cmd.clone()).unwrap(), ack);
        assert!(controls.poll().unwrap().is_none());
        assert_eq!(controls.revision(), 0);
        assert_eq!(controls.values()["input.gainDb"], 0.);
        assert_eq!(
            controls.submit(command("another", 0, "pan", 1.)),
            Err(Fault::RevisionConflict)
        );
        g.push(Some(&input[..1026]), 2, 513).unwrap();
        g.render_pending(&mut out, 2, &c).unwrap();
        assert!(controls.poll().unwrap().is_none());
        assert!((out[1024] - 0.2 * 10_f32.powf(-0.3)).abs() < 1e-6);
        g.submitted();
        let applied = controls.poll().unwrap().unwrap();
        assert_eq!(applied.applied_frame, "513");
        assert_eq!(applied.revision, 1);
        assert_eq!(
            controls.submit(cmd).unwrap(),
            TransactionReceipt::Applied(applied)
        );
        assert!(controls.poll().unwrap().is_none());
        assert_eq!(
            controls.submit(command("one", 1, "level", 2.)),
            Err(Fault::InvalidParam)
        );
    }

    #[test]
    fn invalid_batch_does_not_change_audio_and_lost_device_never_acknowledges() {
        let mut graph = Graph::new(44100, Some((44100, 32))).unwrap();
        let mut controls = graph.connect("test", 1).unwrap();
        let mut cmd = command("bad", 0, "level", -12.);
        cmd.args
            .edits
            .extend(command("x", 0, "duck", 1.).args.edits);
        assert_eq!(controls.submit(cmd), Err(Fault::Unsupported));
        assert_eq!(
            controls.submit(command("bad", 0, "p1.hz", 20000.)),
            Err(Fault::InvalidParam)
        );
        let control = Control::default();
        graph.push(Some(&[0.125; 352]), 2, 176).unwrap();
        let mut out = [0.; 256];
        graph.output(&mut out, 2, &control).unwrap();
        assert!(out[64..].iter().all(|&s| s == 0.125));
        controls.submit(command("ok", 0, "speech", 2.)).unwrap();
        assert_eq!(graph.output(&mut out, 2, &control), Err(Fault::Overload));
        drop(graph);
        assert_eq!(controls.poll(), Err(Fault::DeviceLost));
        assert_eq!(controls.revision(), 0);
        assert_eq!(controls.values()["speech"], 0.);
    }

    #[test]
    fn stop_preempts_writes_and_epoch_isolation_survives_reopen() {
        let mut g = Graph::new(96000, None).unwrap();
        let mut client = g.connect("test", 1).unwrap();
        let c = Control::default();
        client.submit(command("pending", 0, "width", 105.)).unwrap();
        c.stop();
        let mut out = [1.; 17];
        g.output(&mut out, 1, &c).unwrap();
        assert_eq!(out, [0.; 17]);
        assert!(client.poll().unwrap().is_none());
        drop(g);
        assert_eq!(client.poll(), Err(Fault::DeviceLost));
        let mut reopened = Graph::new(48000, None).unwrap();
        let mut next = reopened.connect("test", 2).unwrap();
        assert_eq!(
            next.submit(command("late", 0, "level", 3.)),
            Err(Fault::RevisionConflict)
        );
    }
}
