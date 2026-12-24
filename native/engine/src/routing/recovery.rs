//! 每个作用域一条本机日志。宿主在改动前持久化 Record，落盘失败禁止写入。
//! 监护进程、退出和启动扫描使用同一个 decide。此处没有系统写权限。
use super::{Emergency, Id};
use crate::{Fault, Result};
use serde::{Deserialize, Serialize};

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub enum Scope {
    Console,
    Media,
    Communications,
    App(Id),
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub enum Destination {
    Endpoint(Id),
    FollowSystem,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct Record {
    pub owner: Id,
    pub scope: Scope,
    pub original: Destination,
    pub written: Id,
    /// 仅用户改动递增，包含改走后又改回同一端点的情况。
    pub user_revision: u64,
}

/// 一次针对具体角色的实时读取。未知值不可用缓存补齐。
pub struct Observation {
    pub scope: Scope,
    pub current: Option<Destination>,
    /// 由持久化写入回执或等价的独立证据确认的当前所有者。
    pub owner: Option<Id>,
    pub user_revision: Option<u64>,
    pub original_available: bool,
    pub reliable_write: bool,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Intent {
    Automatic,
    /// 仅在本机说明系统直放不受紧急静音控制并得到用户确认后传入。
    LocalConfirmed,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Action {
    /// 只说明读回原值，不推断是谁完成了归还。
    OriginalObserved,
    PreserveUserChoice,
    ForeignOwner,
    VerifyManually,
    ReconnectOriginal,
    ConfirmDirectPlayback,
    OpenSystemSettings,
    /// 写前必须再次核对作用域、当前值、所有者、用户版本及紧急静音。
    ConditionalWrite,
}

impl Action {
    pub fn release_path(self) -> bool {
        matches!(self, Self::OriginalObserved)
    }
    pub fn guidance(self) -> &'static str {
        match self {
            Self::OriginalObserved => "已读回原路由。系统直放不受 AudioLens 静音控制。",
            Self::PreserveUserChoice => "保留用户后改路径，请核对当前应用和默认输出。",
            Self::ForeignOwner => "其他会话控制此项，请在对应会话检查。",
            Self::VerifyManually => "归还未确认，请核对系统声音设置并重新读取该项。",
            Self::ReconnectOriginal => "请重新连接原设备并复查输出。",
            Self::ConfirmDirectPlayback => "归还可能绕过静音直接播放，请在本机确认。",
            Self::OpenSystemSettings => "请在系统声音设置或音量合成器中切回原输出，再读回确认。",
            Self::ConditionalWrite => "等待条件写入及系统读回，尚未确认归还。",
        }
    }
}

impl Record {
    pub fn validate(&self) -> Result<()> {
        if self.original == Destination::Endpoint(self.written.clone())
            || (self.original == Destination::FollowSystem && !matches!(self.scope, Scope::App(_)))
        {
            return Err(Fault::InvalidParam);
        }
        Ok(())
    }

    /// 调用方用待恢复会话 ID（监护时为原会话）逐项检查。写后传入新的观察值再判定。
    pub fn decide(
        &self,
        session: &Id,
        seen: &Observation,
        emergency: &Emergency,
        intent: Intent,
    ) -> Action {
        use Action::*;
        if self.validate().is_err() || seen.scope != self.scope {
            return VerifyManually;
        }
        if session != &self.owner {
            return ForeignOwner;
        }
        let Some(current) = &seen.current else {
            return VerifyManually;
        };
        if current == &self.original {
            return OriginalObserved;
        }
        if current != &Destination::Endpoint(self.written.clone()) {
            return PreserveUserChoice;
        }
        let Some(revision) = seen.user_revision else {
            return VerifyManually;
        };
        if revision > self.user_revision {
            return PreserveUserChoice;
        }
        if revision < self.user_revision {
            return VerifyManually;
        }
        match &seen.owner {
            None => return VerifyManually,
            Some(owner) if owner != session => return ForeignOwner,
            _ => (),
        }
        if emergency.blocked() && intent != Intent::LocalConfirmed {
            return ConfirmDirectPlayback;
        }
        if !seen.original_available {
            return ReconnectOriginal;
        }
        if !seen.reliable_write {
            return OpenSystemSettings;
        }
        ConditionalWrite
    }
}
