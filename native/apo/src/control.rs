//! 同进程控制槽与回执槽。
//!
//! 阻塞与等待只发生在控制端（非实时）；`APOProcess` 只读取 seqlock 快照并做有界重试，
//! 不分配、不加锁、不做 IO。跨进程共享块定义在 `shared.rs`，此处一并重导出。
use crate::ids::*;
pub use crate::shared::*;
use std::sync::atomic::{AtomicU32, AtomicU64, AtomicU8, Ordering};
use std::sync::Mutex;
use windows::core::HRESULT;

/// 同进程控制命令快照。
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct LocalCommand {
    pub version: u32,
    pub mode: u32,
    pub gain_db: f32,
    pub lease_ms: u32,
}

/// 同进程控制槽：控制端（非实时）写入，实时侧有界 seqlock 读取。
pub struct LocalControl {
    seq: AtomicU32,
    version: AtomicU32,
    mode: AtomicU32,
    gain_bits: AtomicU32,
    lease_ms: AtomicU32,
    last_version: AtomicU32,
    write_lock: Mutex<()>,
}

impl LocalControl {
    pub fn new() -> Self {
        Self {
            seq: AtomicU32::new(0),
            version: AtomicU32::new(0),
            mode: AtomicU32::new(MODE_PASSTHROUGH),
            gain_bits: AtomicU32::new(0.0f32.to_bits()),
            lease_ms: AtomicU32::new(1000),
            last_version: AtomicU32::new(0),
            write_lock: Mutex::new(()),
        }
    }

    /// 校验并发布控制命令。版本必须严格大于此前已接收版本与组件已应用版本。
    pub fn publish(
        &self,
        version: u32,
        mode: u32,
        gain_db: f32,
        lease_ms: u32,
        applied_version: u32,
    ) -> Result<(), HRESULT> {
        if version == 0 || mode > MODE_MUTE {
            return Err(E_INVALIDARG);
        }
        if !gain_db.is_finite() || !(GAIN_MIN_DB..=GAIN_MAX_DB).contains(&gain_db) {
            return Err(E_INVALIDARG);
        }
        if !(LEASE_MIN_MS..=LEASE_MAX_MS).contains(&lease_ms) {
            return Err(E_INVALIDARG);
        }
        let guard = self.write_lock.lock().unwrap_or_else(|e| e.into_inner());
        let floor = self
            .last_version
            .load(Ordering::Acquire)
            .max(self.version.load(Ordering::Acquire))
            .max(applied_version);
        if version <= floor {
            return Err(E_INVALIDARG);
        }
        let seq = self.seq.load(Ordering::Relaxed);
        let even = seq & !1;
        self.seq.store(even | 1, Ordering::Release);
        self.version.store(version, Ordering::Relaxed);
        self.mode.store(mode, Ordering::Relaxed);
        self.gain_bits.store(gain_db.to_bits(), Ordering::Relaxed);
        self.lease_ms.store(lease_ms, Ordering::Relaxed);
        self.seq.store(even.wrapping_add(2), Ordering::Release);
        self.last_version.store(version, Ordering::Release);
        drop(guard);
        Ok(())
    }

    /// 实时侧读取最新命令；无命令或正在更新时返回 `None`。
    pub fn read(&self) -> Option<LocalCommand> {
        for _ in 0..4 {
            let s1 = self.seq.load(Ordering::Acquire);
            if s1 & 1 != 0 {
                continue;
            }
            let version = self.version.load(Ordering::Relaxed);
            let mode = self.mode.load(Ordering::Relaxed);
            let gain_db = f32::from_bits(self.gain_bits.load(Ordering::Relaxed));
            let lease_ms = self.lease_ms.load(Ordering::Relaxed);
            let s2 = self.seq.load(Ordering::Acquire);
            if s1 == s2 {
                if version == 0 {
                    return None;
                }
                return Some(LocalCommand {
                    version,
                    mode,
                    gain_db,
                    lease_ms,
                });
            }
        }
        None
    }
}

/// 实际生效回执快照。
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Receipt {
    pub version: u32,
    pub mode: u32,
    pub frame: u64,
}

/// 回执槽：实时侧单写者写，控制端 seqlock 读。
pub struct ReceiptSlot {
    seq: AtomicU32,
    valid: AtomicU8,
    version: AtomicU32,
    mode: AtomicU32,
    frame: AtomicU64,
}

impl ReceiptSlot {
    pub fn new() -> Self {
        Self {
            seq: AtomicU32::new(0),
            valid: AtomicU8::new(0),
            version: AtomicU32::new(0),
            mode: AtomicU32::new(0),
            frame: AtomicU64::new(0),
        }
    }

    fn begin(&self) -> u32 {
        let seq = self.seq.load(Ordering::Relaxed);
        let even = seq & !1;
        self.seq.store(even | 1, Ordering::Release);
        even
    }
    fn end(&self, even: u32) {
        self.seq.store(even.wrapping_add(2), Ordering::Release);
    }

    /// 实时侧发布有效回执。
    pub fn publish(&self, version: u32, mode: u32, frame: u64) {
        let even = self.begin();
        self.version.store(version, Ordering::Relaxed);
        self.mode.store(mode, Ordering::Relaxed);
        self.frame.store(frame, Ordering::Relaxed);
        self.valid.store(1, Ordering::Relaxed);
        self.end(even);
    }

    /// 清除回执（新的锁定开始，尚无有效回执）。
    pub fn clear(&self) {
        let even = self.begin();
        self.valid.store(0, Ordering::Relaxed);
        self.version.store(0, Ordering::Relaxed);
        self.mode.store(0, Ordering::Relaxed);
        self.frame.store(0, Ordering::Relaxed);
        self.end(even);
    }

    /// 控制端读取回执；尚无有效回执或正在写入时返回 `None`。
    pub fn read(&self) -> Option<Receipt> {
        for _ in 0..8 {
            let s1 = self.seq.load(Ordering::Acquire);
            if s1 & 1 != 0 {
                std::hint::spin_loop();
                continue;
            }
            let valid = self.valid.load(Ordering::Relaxed);
            let version = self.version.load(Ordering::Relaxed);
            let mode = self.mode.load(Ordering::Relaxed);
            let frame = self.frame.load(Ordering::Relaxed);
            let s2 = self.seq.load(Ordering::Acquire);
            if s1 == s2 {
                if valid == 0 {
                    return None;
                }
                return Some(Receipt {
                    version,
                    mode,
                    frame,
                });
            }
        }
        None
    }
}
