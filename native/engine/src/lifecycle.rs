use crate::{Fault, Result};
use serde::Serialize;
use std::sync::atomic::{AtomicBool, Ordering};

#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum Phase {
    #[default]
    Idle,
    Preparing,
    Ready,
    Running,
    Stopping,
    Degraded,
    Faulted,
}

#[derive(Debug, Default, Serialize)]
pub struct Session {
    phase: Phase,
    epoch: u32,
    failure: Option<Fault>,
}

impl Session {
    pub fn phase(&self) -> Phase {
        self.phase
    }
    pub fn prepare(&mut self, confirmed: bool) -> Result<u32> {
        if !confirmed {
            return Err(Fault::PermissionDenied);
        }
        if !matches!(self.phase, Phase::Idle | Phase::Degraded | Phase::Faulted) {
            return Err(Fault::DeviceBusy);
        }
        self.epoch = self.epoch.checked_add(1).ok_or(Fault::Overload)?;
        self.phase = Phase::Preparing;
        self.failure = None;
        Ok(self.epoch)
    }
    pub fn advance(&mut self, epoch: u32, next: Phase) -> Result<()> {
        use Phase::*;
        if epoch != self.epoch
            || !matches!(
                (self.phase, next),
                (Preparing, Ready)
                    | (Ready, Running)
                    | (Preparing | Ready | Running | Degraded | Faulted, Stopping)
                    | (Stopping | Idle, Idle)
            )
        {
            return Err(Fault::RevisionConflict);
        }
        self.phase = next;
        Ok(())
    }
    pub fn fail(&mut self, epoch: u32, fault: Fault, control: &Control) {
        if epoch != self.epoch || matches!(self.phase, Phase::Idle | Phase::Stopping) {
            return;
        }
        control.stop();
        self.phase = match fault {
            Fault::DeviceLost | Fault::DeviceBusy | Fault::Timeout => Phase::Degraded,
            _ => Phase::Faulted,
        };
        self.failure = Some(fault);
    }
}

/// 一个 epoch 独占一份控制字。停止后不能用解除静音重开旧路径。
#[derive(Default)]
pub struct Control {
    mute: AtomicBool,
    stop: AtomicBool,
}
impl Control {
    pub fn emergency(&self) {
        self.mute.store(true, Ordering::Release);
    }
    pub fn stop(&self) {
        self.stop.store(true, Ordering::Release);
        self.emergency();
    }
    pub fn stopped(&self) -> bool {
        self.stop.load(Ordering::Acquire)
    }
    pub fn muted(&self) -> bool {
        self.stopped() || self.mute.load(Ordering::Acquire)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn cancel_and_stale_device_notice() {
        let mut s = Session::default();
        assert_eq!(s.prepare(false), Err(Fault::PermissionDenied));
        let old = s.prepare(true).unwrap();
        assert_eq!(s.prepare(true), Err(Fault::DeviceBusy));
        assert!(s.advance(old, Phase::Running).is_err());
        s.advance(old, Phase::Stopping).unwrap();
        s.advance(old, Phase::Idle).unwrap();
        s.advance(old, Phase::Idle).unwrap();
        let next = s.prepare(true).unwrap();
        let control = Control::default();
        s.fail(old, Fault::DeviceLost, &control);
        assert!(!control.muted());
        assert!(s.advance(old, Phase::Ready).is_err());
        s.advance(next, Phase::Ready).unwrap();
        s.advance(next, Phase::Running).unwrap();
        s.fail(next, Fault::DeviceLost, &control);
        assert!(control.muted() && control.stopped());
        assert_eq!(s.phase(), Phase::Degraded);
        assert_eq!(s.prepare(false), Err(Fault::PermissionDenied));
        let retry = s.prepare(true).unwrap();
        assert!(retry > next);
        s.fail(retry, Fault::Overload, &Control::default());
        assert_eq!(s.phase(), Phase::Faulted);
    }
}
