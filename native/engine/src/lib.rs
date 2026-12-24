//! AudioLens 原生音频引擎。设备枚举与开流使用不同的显式入口。
pub const PROTOCOL_VERSION: u32 = 1;

#[cfg(windows)]
pub mod apo_host;
mod channel_slot;
mod coefficients;
pub mod console;
#[cfg(windows)]
pub mod devices;
pub mod fixture;
pub mod graph;
pub mod lifecycle;
#[cfg(windows)]
pub mod media;
#[cfg(windows)]
pub mod media_decode;
pub mod mixer;
#[cfg(windows)]
pub mod playback;
pub mod record_queue;
pub mod recorder;
#[cfg(windows)]
pub mod resident;
pub mod routing;
#[cfg(windows)]
mod stream;
pub mod transaction;

#[derive(Debug, Copy, Clone, PartialEq, Eq, serde::Serialize)]
#[serde(rename_all = "SCREAMING_SNAKE_CASE")]
pub enum Fault {
    InvalidParam,
    PermissionDenied,
    DeviceBusy,
    DeviceLost,
    Unsupported,
    RouteCycle,
    ApprovalRequired,
    StorageFull,
    WriteStall,
    ModelTimeout,
    IncompleteSession,
    Overload,
    RevisionConflict,
    Timeout,
    Internal,
}

impl Fault {
    pub fn exit_code(self) -> i32 {
        match self {
            Self::InvalidParam | Self::RouteCycle => 2,
            Self::PermissionDenied | Self::ApprovalRequired => 3,
            Self::RevisionConflict => 4,
            Self::DeviceLost | Self::DeviceBusy | Self::Unsupported => 5,
            Self::Timeout | Self::ModelTimeout => 6,
            Self::Internal
            | Self::Overload
            | Self::StorageFull
            | Self::WriteStall
            | Self::IncompleteSession => 1,
        }
    }
}

pub type Result<T> = std::result::Result<T, Fault>;
