//! 仅在控制线程调用。每个物理总线一个 Bus，所有物理与虚拟出口共用 Emergency。
//! 宿主串行处理通知和块边界提交，未提交的新流必须保持数字静音。
mod identity;
pub mod isolation;
pub mod recovery;
use crate::{Fault, Result};
pub use identity::*;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};

#[derive(Default)]
pub struct Emergency(AtomicBool);

impl Emergency {
    pub fn stop(&self) {
        self.0.store(true, Ordering::SeqCst);
    }
    /// 仅限已鉴权的本机解除操作。
    pub fn clear_local(&self) {
        self.0.store(false, Ordering::SeqCst);
    }
    pub fn blocked(&self) -> bool {
        self.0.load(Ordering::SeqCst)
    }
}

/// 每次尝试唯一，避免不同总线和重建会话之间错配回执。
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Ticket(u64);

fn next_ticket() -> Result<Ticket> {
    static NEXT: AtomicU64 = AtomicU64::new(1);
    NEXT.fetch_update(Ordering::Relaxed, Ordering::Relaxed, |n| n.checked_add(1))
        .map(Ticket)
        .map_err(|_| Fault::Internal)
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Target {
    pub id: Id,
    pub mix: Mix,
    pub content: Revision,
    /// 仅应用到该物理输出支路。
    pub compensation: Option<Revision>,
    pub draft: Option<Revision>,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Active {
    pub stream: Ticket,
    pub target: Target,
    pub epoch: u64,
    pub applied_frame: u64,
    pub system_muted: bool,
    pub mute_sequence: u64,
}

/// 只接受最新重枚举结果。旧流缺乏有效位置和状态读回时按失效处理。
pub struct Check<'a> {
    pub output: &'a Output,
    pub roles_verified: bool,
    pub old_live: Option<(Ticket, u64)>,
    pub headroom_db: f32,
}

/// 宿主在块边界核实实际图版本、协商格式和端点/会话静音后提交。
pub struct Applied {
    pub target: Target,
    pub frame: u64,
    pub system_muted: Option<bool>,
    /// 实际读回时的通知序号，屏蔽开流期间排队的更早通知。
    pub mute_sequence: u64,
}

#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct RecoveryTimes {
    /// 本次中断的单调微秒时间与流位置，由宿主落入工程事件。
    pub first_fault_us: Option<u64>,
    pub failed_stream: Option<Ticket>,
    pub muted_us: Option<u64>,
    pub available_us: Option<u64>,
    pub confirmed_us: Option<u64>,
    pub old_position: Option<u64>,
    pub first_frame: Option<u64>,
}

struct Attempt {
    ticket: Ticket,
    plan: Option<Target>,
}

pub struct Bus {
    prefs: Preferences,
    pin: Option<Id>,
    desired: Option<Id>,
    pending: Option<Attempt>,
    active: Option<Active>,
    content: Revision,
    epoch: u64,
    user_muted: bool,
    bypass: bool,
    times: RecoveryTimes,
}

impl Bus {
    pub fn new(prefs: Preferences, content: Revision, epoch: u64) -> Self {
        Self {
            desired: prefs.last.clone(),
            prefs,
            pin: None,
            pending: None,
            active: None,
            content,
            epoch,
            user_muted: false,
            bypass: true,
            times: RecoveryTimes::default(),
        }
    }
    pub fn preferences(&self) -> &Preferences {
        &self.prefs
    }
    pub fn desired(&self) -> Option<&Id> {
        self.desired.as_ref()
    }
    pub fn active(&self) -> Option<&Active> {
        self.active.as_ref()
    }
    pub fn times(&self) -> &RecoveryTimes {
        &self.times
    }
    pub fn pending(&self) -> Option<Ticket> {
        self.pending.as_ref().map(|a| a.ticket)
    }
    pub fn candidate(&self, devices: &[Output]) -> Option<Id> {
        self.prefs.suggest(
            devices,
            self.pin.as_ref(),
            self.active.as_ref().map(|a| &a.target.id),
        )
    }
    pub fn prioritize(&mut self, order: Option<Vec<Id>>) -> Result<()> {
        self.prefs.prioritize(order)
    }
    pub fn unpin(&mut self) {
        self.pin = None;
        self.pending = None;
    }
    pub fn forget(&mut self, id: &Id) {
        self.prefs.forget(id);
        if self.desired.as_ref() == Some(id) {
            self.desired = None;
            self.unpin();
        }
        if self.active.as_ref().is_some_and(|a| &a.target.id == id) {
            self.active = None;
        }
    }
    pub fn set_user_mute(&mut self, muted: bool) {
        self.user_muted = muted;
    }
    pub fn user_muted(&self) -> bool {
        self.user_muted
    }
    pub fn set_bypass(&mut self, bypass: bool) {
        self.bypass = bypass;
    }
    pub fn bypassed(&self) -> bool {
        self.bypass
    }
    pub fn blocked(&self, emergency: &Emergency) -> bool {
        emergency.blocked()
            || self.user_muted
            || self.active.as_ref().is_none_or(|a| a.system_muted)
    }

    /// 同一流也可能先收到更新的会话通知。未知状态关闸，不能用迟到的解除通知开闸。
    pub fn observe_mute(
        &mut self,
        stream: Ticket,
        sequence: u64,
        muted: Option<bool>,
    ) -> Result<()> {
        let active = self
            .active
            .as_mut()
            .filter(|a| a.stream == stream && sequence > a.mute_sequence)
            .ok_or(Fault::RevisionConflict)?;
        active.mute_sequence = sequence;
        active.system_muted = muted.unwrap_or(true);
        Ok(())
    }

    /// 手选本身即对该确切 ID 的本机确认。重复选择会使先前的异步任务失效。
    pub fn select_local(
        &mut self,
        output: &Output,
        binding: Option<Binding>,
        now_us: u64,
    ) -> Result<Ticket> {
        self.prefs.confirm(output)?;
        if let Some(b) = binding {
            self.prefs.bind(&output.id, b)?;
        }
        self.prefs.last = Some(output.id.clone());
        self.desired = Some(output.id.clone());
        self.pin = Some(output.id.clone());
        self.pending = None;
        self.begin(Some(now_us))
    }

    /// 启动/重连只重试原意图。优先级建议必须经过 select_local，不能自动替换。
    /// 自动尝试传 None，不能把重试调度时间记作用户确认。
    pub fn retry(&mut self, confirmed_us: Option<u64>) -> Result<Ticket> {
        let id = self.desired.as_ref().ok_or(Fault::ApprovalRequired)?;
        self.prefs.binding(id)?;
        if let Some(t) = self.pending() {
            return Ok(t);
        }
        if self.active.as_ref().is_some_and(|a| &a.target.id == id) {
            return Err(Fault::RevisionConflict);
        }
        self.begin(confirmed_us)
    }

    fn begin(&mut self, confirmed_us: Option<u64>) -> Result<Ticket> {
        let ticket = next_ticket()?;
        if self.active.is_some() {
            self.times = RecoveryTimes::default();
        }
        self.times.available_us = None;
        self.times.confirmed_us = confirmed_us.or(self.times.confirmed_us);
        self.pending = Some(Attempt { ticket, plan: None });
        Ok(ticket)
    }

    /// 设备通知与会话通知均携带注册时的流代次。同一流的第二次失效不会再发起重开。
    pub fn invalidate(
        &mut self,
        stream: Ticket,
        fault_us: u64,
        muted_us: u64,
        position: u64,
    ) -> bool {
        // 两个来源的投递顺序不代表故障时间。仅修正当前中断的证据，不再触发动作。
        if self.times.failed_stream == Some(stream) && self.active.is_none() {
            if self
                .times
                .first_fault_us
                .is_some_and(|time| fault_us < time)
            {
                self.times.first_fault_us = Some(fault_us);
                self.times.old_position = Some(position);
            }
            return false;
        }
        // 目标尚在预热时失效，只取消该次尝试，不影响仍有效的旧输出。
        if self.pending() == Some(stream) {
            self.pending = None;
            if self.active.is_none() {
                self.times.failed_stream.get_or_insert(stream);
                self.times.first_fault_us.get_or_insert(fault_us);
                self.times.muted_us.get_or_insert(muted_us);
            }
            return true;
        }
        if !self.active.as_ref().is_some_and(|a| a.stream == stream) {
            return false;
        }
        // 旧端点掉线不能取消另一个端点上更新的手选。相同端点则须重新协商。
        if self.active.as_ref().map(|a| &a.target.id) == self.desired() {
            self.pending = None;
        }
        self.active = None;
        self.times = RecoveryTimes {
            failed_stream: Some(stream),
            first_fault_us: Some(fault_us),
            confirmed_us: self.pending.as_ref().and(self.times.confirmed_us),
            available_us: self.pending.as_ref().and(self.times.available_us),
            muted_us: Some(muted_us),
            old_position: Some(position),
            ..Default::default()
        };
        true
    }

    /// 预检或打开失败时旧流也须有当前存活证据；迟到的失败无权关停新流。
    pub fn reject(&mut self, ticket: Ticket, old_live: Option<(Ticket, u64)>) -> Result<()> {
        if self.pending() != Some(ticket) {
            return Err(Fault::RevisionConflict);
        }
        self.pending = None;
        self.check_old(old_live);
        Ok(())
    }
    fn check_old(&mut self, live: Option<(Ticket, u64)>) {
        if let Some(a) = &self.active {
            match live {
                Some((stream, pos)) if stream == a.stream => self.times.old_position = Some(pos),
                _ => self.active = None,
            }
        }
    }

    /// 先按确切绑定生成预览，宿主据此计算安全余量。
    pub fn preview(&self, output: &Output) -> Result<Target> {
        if self.desired() != Some(&output.id) {
            return Err(Fault::ApprovalRequired);
        }
        let b = self.prefs.binding(&output.id)?;
        Ok(Target {
            id: output.id.clone(),
            mix: output.eligible()?,
            content: b.preset.clone().unwrap_or_else(|| self.content.clone()),
            compensation: b.compensation.clone(),
            draft: b.draft.clone(),
        })
    }

    pub fn preflight(&mut self, ticket: Ticket, check: Check<'_>, now_us: u64) -> Result<Target> {
        if !self
            .pending
            .as_ref()
            .is_some_and(|a| a.ticket == ticket && a.plan.is_none())
        {
            return Err(Fault::RevisionConflict);
        }
        self.check_old(check.old_live);
        self.pending = None;
        let target = self.preview(check.output)?;
        if !check.roles_verified {
            return Err(Fault::DeviceLost);
        }
        if !check.headroom_db.is_finite() || check.headroom_db < 0.0 {
            return Err(Fault::Overload);
        }
        self.times.available_us = Some(now_us);
        self.pending = Some(Attempt {
            ticket,
            plan: Some(target.clone()),
        });
        Ok(target)
    }

    /// 仅在实际块边界回执匹配后发布新快照。回执不明时禁止推断旧图仍在运行。
    pub fn applied(&mut self, ticket: Ticket, actual: Applied) -> Result<()> {
        if self.pending() != Some(ticket) {
            return Err(Fault::RevisionConflict);
        }
        let plan = self.pending.take().and_then(|a| a.plan);
        self.active = None;
        if plan.as_ref() != Some(&actual.target) {
            return Err(Fault::RevisionConflict);
        }
        let system_muted = actual.system_muted.ok_or(Fault::DeviceLost)?;
        self.epoch = self.epoch.checked_add(1).ok_or(Fault::Internal)?;
        self.content = actual.target.content.clone();
        self.times.first_frame = None;
        self.active = Some(Active {
            stream: ticket,
            target: actual.target,
            epoch: self.epoch,
            applied_frame: actual.frame,
            system_muted,
            mute_sequence: actual.mute_sequence,
        });
        Ok(())
    }

    /// 只接收后端确认的首个有效帧，不把开流时间当成出声证据。
    pub fn first_frame(&mut self, stream: Ticket, frame: u64, emergency: &Emergency) -> Result<()> {
        if self.blocked(emergency)
            || !self
                .active
                .as_ref()
                .is_some_and(|a| a.stream == stream && frame >= a.applied_frame)
        {
            return Err(Fault::RevisionConflict);
        }
        self.times.first_frame.get_or_insert(frame);
        Ok(())
    }
}
