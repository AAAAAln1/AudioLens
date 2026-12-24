//! 跨进程 APO 控制共享块宿主（与 `native/apo/control.h` 的 AudioLensApoControlBlock 逐字段一致）。
//!
//! 宿主只创建并持有共享映射、发布 desired、续租租约、读取组件回写的 actual；
//! “已生效”回执只在组件实际回写且版本/序号/模式与本次期望一致时生成。
//! 紧急静音锁存只能通过显式 `clear_emergency_mute(true)` 携带解除标志下发，
//! 任何普通命令、续租或关闭路径都不携带该标志。
use crate::transaction::{Command, TransactionReceipt, TransactionStore};
use crate::{Fault, Result};
use serde_json::{json, Value};
use std::collections::BTreeMap;
use std::sync::atomic::{fence, AtomicI32, AtomicI64, AtomicU32, AtomicU64, Ordering};
use std::time::{Duration, Instant};
use windows::core::PCWSTR;
use windows::Win32::Foundation::{CloseHandle, HANDLE, INVALID_HANDLE_VALUE};
use windows::Win32::System::Memory::{
    CreateFileMappingW, MapViewOfFile, UnmapViewOfFile, FILE_MAP_READ, FILE_MAP_WRITE,
    MEMORY_MAPPED_VIEW_ADDRESS, PAGE_READWRITE,
};
use windows::Win32::System::Performance::{QueryPerformanceCounter, QueryPerformanceFrequency};

pub const AL_APO_SHM_MAGIC: u32 = 0x414C_4150;
pub const AL_APO_SHM_LAYOUT_VERSION: u32 = 2;
pub const AL_APO_SHM_SIZE: usize = 128;
pub const AL_APO_SHM_NAME: &str = "Local\\AudioLens.ApoControl.v1";
pub const AL_APO_SHM_ENV: &str = "AUDIOLENS_APO_CONTROL_SHM";

pub const AL_APO_MODE_PASSTHROUGH: u32 = 0;
pub const AL_APO_MODE_PEAK_EQ: u32 = 1;
pub const AL_APO_MODE_MUTE: u32 = 2;
pub const AL_APO_GAIN_MIN_MILLIDB: i32 = -12_000;
pub const AL_APO_GAIN_MAX_MILLIDB: i32 = 12_000;
pub const AL_APO_LEASE_MIN_MS: u32 = 1;
pub const AL_APO_LEASE_MAX_MS: u32 = 5_000;

pub const AL_APO_CTRL_FLAG_CLEAR_EMERGENCY_MUTE: u32 = 1;
pub const AL_APO_CTRL_FLAG_KNOWN_MASK: u32 = AL_APO_CTRL_FLAG_CLEAR_EMERGENCY_MUTE;

pub const AL_APO_ACTUAL_FLAG_LEASE_ACTIVE: u32 = 1;
pub const AL_APO_ACTUAL_FLAG_EMERGENCY_LATCHED: u32 = 2;
pub const AL_APO_ACTUAL_FLAG_SHARED_ATTACHED: u32 = 4;
pub const AL_APO_ACTUAL_FLAG_FAULT: u32 = 8;

pub const APO_PARAM_EQ_ON: &str = "apo.eqOn";
pub const APO_PARAM_EQ_GAIN_DB: &str = "apo.eqGainDb";
pub const APO_PARAMS: [&str; 2] = [APO_PARAM_EQ_ON, APO_PARAM_EQ_GAIN_DB];
const EPOCH: u64 = 1;
const NOMINAL_RATE: u32 = 48_000;
const HISTORY_LIMIT: usize = 64;

/// 与 `control.h` 的 AudioLensApoControlBlock 逐字段对应的共享块。
#[repr(C)]
struct SharedBlock {
    magic: AtomicU32,
    layout_version: AtomicU32,
    session: AtomicU64,
    desired_seq: AtomicU32,
    desired_version: AtomicU32,
    desired_mode: AtomicU32,
    desired_gain_millidb: AtomicI32,
    lease_ms: AtomicU32,
    desired_flags: AtomicU32,
    desired_reserved: AtomicU64,
    actual_seq: AtomicU32,
    ack_desired_seq: AtomicU32,
    actual_version: AtomicU32,
    actual_mode: AtomicU32,
    actual_frame: AtomicU64,
    actual_processed: AtomicU64,
    actual_generation: AtomicU64,
    actual_deadline_qpc: AtomicI64,
    actual_qpc: AtomicI64,
    actual_flags: AtomicU32,
    component_pid: AtomicU32,
    sample_rate: AtomicU32,
    channels: AtomicU32,
    actual_lock_generation: AtomicU32,
    reserved2: AtomicU32,
}

const _: () = assert!(std::mem::size_of::<SharedBlock>() == AL_APO_SHM_SIZE);
const _: () = assert!(std::mem::align_of::<SharedBlock>() == 8);

/// 宿主读取到的组件实际回写。
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct ActualBlock {
    pub seq: u32,
    pub ack_desired_seq: u32,
    pub version: u32,
    pub mode: u32,
    pub flags: u32,
    pub frame: u64,
    pub processed: u64,
    pub generation: u64,
    pub lock_generation: u32,
    pub deadline_qpc: i64,
    pub qpc: i64,
    pub pid: u32,
    pub sample_rate: u32,
    pub channels: u32,
}

/// 期望命令快照（与组件读取语义一致）。
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct DesiredBlock {
    pub seq: u32,
    pub session: u64,
    pub version: u32,
    pub mode: u32,
    pub gain_millidb: i32,
    pub lease_ms: u32,
    pub flags: u32,
}

/// 共享映射。宿主是映射的创建者；Drop 时解除视图并关闭句柄。
struct ApoShared {
    handle: HANDLE,
    view: MEMORY_MAPPED_VIEW_ADDRESS,
    ptr: *mut SharedBlock,
}

// SAFETY: 映射视图只在 ApoHost 单个控制线程访问；实时侧通过共享内存原子读写。
unsafe impl Send for ApoShared {}

impl ApoShared {
    fn create(name: &str) -> Result<Self> {
        let wide: Vec<u16> = name.encode_utf16().chain(std::iter::once(0)).collect();
        // SAFETY: wide 以 NUL 结尾且在调用期间存活；创建 128 字节命名页。
        let handle = unsafe {
            CreateFileMappingW(
                INVALID_HANDLE_VALUE,
                None,
                PAGE_READWRITE,
                0,
                AL_APO_SHM_SIZE as u32,
                PCWSTR(wide.as_ptr()),
            )
        }
        .map_err(|_| Fault::Internal)?;
        let view = unsafe {
            MapViewOfFile(
                handle,
                FILE_MAP_READ | FILE_MAP_WRITE,
                0,
                0,
                AL_APO_SHM_SIZE,
            )
        };
        if view.Value.is_null() {
            unsafe {
                let _ = CloseHandle(handle);
            }
            return Err(Fault::Internal);
        }
        let ptr = view.Value as *mut SharedBlock;
        // 先清零整块，再以 Release 发布魔数与布局版本，避免组件看到半初始化头部。
        // SAFETY: ptr 指向映射页内的 128 字节。
        unsafe {
            std::ptr::write_bytes(ptr as *mut u8, 0, AL_APO_SHM_SIZE);
            let block = &*ptr;
            block.magic.store(AL_APO_SHM_MAGIC, Ordering::Relaxed);
            block
                .layout_version
                .store(AL_APO_SHM_LAYOUT_VERSION, Ordering::Relaxed);
        }
        fence(Ordering::Release);
        Ok(Self { handle, view, ptr })
    }

    /// 发布期望命令，返回组件回执中应匹配的 desired_seq（偶数稳定值）。
    fn publish(
        &self,
        session: u64,
        version: u32,
        mode: u32,
        gain_millidb: i32,
        lease_ms: u32,
        flags: u32,
    ) -> u32 {
        // SAFETY: ptr 由本结构独占映射且在 Drop 前有效。
        let block = unsafe { &*self.ptr };
        let seq = block.desired_seq.load(Ordering::Relaxed);
        let even = seq & !1;
        block.desired_seq.store(even | 1, Ordering::Release);
        block.session.store(session, Ordering::Relaxed);
        block.desired_version.store(version, Ordering::Relaxed);
        block.desired_mode.store(mode, Ordering::Relaxed);
        block
            .desired_gain_millidb
            .store(gain_millidb, Ordering::Relaxed);
        block.lease_ms.store(lease_ms, Ordering::Relaxed);
        block.desired_flags.store(flags, Ordering::Relaxed);
        block.desired_reserved.store(0, Ordering::Relaxed);
        let next = even.wrapping_add(2);
        block.desired_seq.store(next, Ordering::Release);
        next
    }

    fn read_actual(&self) -> Option<ActualBlock> {
        // SAFETY: 同 publish；actual 由组件单写者 seqlock 发布。
        let block = unsafe { &*self.ptr };
        for _ in 0..16 {
            let s1 = block.actual_seq.load(Ordering::Acquire);
            if s1 & 1 != 0 {
                std::hint::spin_loop();
                continue;
            }
            let actual = ActualBlock {
                seq: s1,
                ack_desired_seq: block.ack_desired_seq.load(Ordering::Relaxed),
                version: block.actual_version.load(Ordering::Relaxed),
                mode: block.actual_mode.load(Ordering::Relaxed),
                flags: block.actual_flags.load(Ordering::Relaxed),
                frame: block.actual_frame.load(Ordering::Relaxed),
                processed: block.actual_processed.load(Ordering::Relaxed),
                generation: block.actual_generation.load(Ordering::Relaxed),
                lock_generation: block.actual_lock_generation.load(Ordering::Relaxed),
                deadline_qpc: block.actual_deadline_qpc.load(Ordering::Relaxed),
                qpc: block.actual_qpc.load(Ordering::Relaxed),
                pid: block.component_pid.load(Ordering::Relaxed),
                sample_rate: block.sample_rate.load(Ordering::Relaxed),
                channels: block.channels.load(Ordering::Relaxed),
            };
            let s2 = block.actual_seq.load(Ordering::Acquire);
            if s1 == s2 {
                return Some(actual);
            }
        }
        None
    }

    #[cfg(test)]
    fn read_desired(&self) -> Option<DesiredBlock> {
        read_desired(self.ptr)
    }

    #[cfg(test)]
    fn write_actual_for_test(&self, actual: &ActualBlock, now_qpc: i64) {
        write_actual(self.ptr, actual, now_qpc);
    }
}

impl Drop for ApoShared {
    fn drop(&mut self) {
        unsafe {
            let _ = UnmapViewOfFile(self.view);
            let _ = CloseHandle(self.handle);
        }
    }
}

/// 组件实时侧读取 desired 的等价实现（单测模拟组件用）。
#[cfg(test)]
fn read_desired(ptr: *const SharedBlock) -> Option<DesiredBlock> {
    if ptr.is_null() {
        return None;
    }
    // SAFETY: 测试独占映射页。
    let block = unsafe { &*ptr };
    if block.magic.load(Ordering::Acquire) != AL_APO_SHM_MAGIC
        || block.layout_version.load(Ordering::Acquire) != AL_APO_SHM_LAYOUT_VERSION
    {
        return None;
    }
    for _ in 0..4 {
        let s1 = block.desired_seq.load(Ordering::Acquire);
        if s1 & 1 != 0 {
            continue;
        }
        let session = block.session.load(Ordering::Relaxed);
        let version = block.desired_version.load(Ordering::Relaxed);
        let mode = block.desired_mode.load(Ordering::Relaxed);
        let gain_millidb = block.desired_gain_millidb.load(Ordering::Relaxed);
        let lease_ms = block.lease_ms.load(Ordering::Relaxed);
        let flags = block.desired_flags.load(Ordering::Relaxed);
        let s2 = block.desired_seq.load(Ordering::Acquire);
        if s1 == s2 {
            return Some(DesiredBlock {
                seq: s1,
                session,
                version,
                mode,
                gain_millidb,
                lease_ms,
                flags,
            });
        }
    }
    None
}

/// 组件回写 actual 的等价实现（单测模拟组件用）。
#[cfg(test)]
fn write_actual(ptr: *mut SharedBlock, actual: &ActualBlock, now_qpc: i64) {
    if ptr.is_null() {
        return;
    }
    // SAFETY: 测试独占映射页。
    let block = unsafe { &*ptr };
    let seq = block.actual_seq.load(Ordering::Relaxed);
    if seq & 1 != 0 {
        return;
    }
    if block
        .actual_seq
        .compare_exchange(seq, seq + 1, Ordering::Acquire, Ordering::Relaxed)
        .is_err()
    {
        return;
    }
    block
        .ack_desired_seq
        .store(actual.ack_desired_seq, Ordering::Relaxed);
    block
        .actual_version
        .store(actual.version, Ordering::Relaxed);
    block.actual_mode.store(actual.mode, Ordering::Relaxed);
    block.actual_flags.store(actual.flags, Ordering::Relaxed);
    block.actual_frame.store(actual.frame, Ordering::Relaxed);
    block
        .actual_processed
        .store(actual.processed, Ordering::Relaxed);
    block
        .actual_generation
        .store(actual.generation, Ordering::Relaxed);
    block
        .actual_lock_generation
        .store(actual.lock_generation, Ordering::Relaxed);
    block
        .actual_deadline_qpc
        .store(actual.deadline_qpc, Ordering::Relaxed);
    block.component_pid.store(actual.pid, Ordering::Relaxed);
    block
        .sample_rate
        .store(actual.sample_rate, Ordering::Relaxed);
    block.channels.store(actual.channels, Ordering::Relaxed);
    block.actual_qpc.store(now_qpc, Ordering::Relaxed);
    block.actual_seq.store(seq + 2, Ordering::Release);
}

pub fn qpc_frequency() -> i64 {
    static FREQ: std::sync::OnceLock<i64> = std::sync::OnceLock::new();
    *FREQ.get_or_init(|| {
        let mut f = 0i64;
        unsafe {
            let _ = QueryPerformanceFrequency(&mut f);
        }
        if f > 0 {
            f
        } else {
            10_000_000
        }
    })
}

#[inline]
pub fn qpc_now() -> i64 {
    let mut c = 0i64;
    unsafe {
        let _ = QueryPerformanceCounter(&mut c);
    }
    c
}

#[inline]
fn ms_ticks(ms: u64) -> i64 {
    (i128::from(ms) * i128::from(qpc_frequency()) / 1000).min(i128::from(i64::MAX)) as i64
}

/// host-apo 的可调时序参数。测试可缩短租约/关闭自动续租。
#[derive(Clone, Copy, Debug)]
pub struct ApoConfig {
    /// 下发给组件的租约（1..=5000 ms）；租约过期后组件下一块自动直通。
    pub lease_ms: u32,
    /// 续租周期（ms）；0 表示不自动续租（测试/诊断用）。
    pub renew_ms: u64,
    /// 等待组件回执的时限（ms）。
    pub ack_timeout_ms: u64,
    /// 组件回写超过该时长未更新即视为无活跃音频流（未生效）。
    pub attach_ttl_ms: u64,
}

impl Default for ApoConfig {
    fn default() -> Self {
        Self {
            lease_ms: 2_000,
            renew_ms: 700,
            ack_timeout_ms: 1_500,
            attach_ttl_ms: 1_000,
        }
    }
}

impl ApoConfig {
    fn normalized(mut self) -> Self {
        self.lease_ms = self
            .lease_ms
            .clamp(AL_APO_LEASE_MIN_MS, AL_APO_LEASE_MAX_MS);
        if self.ack_timeout_ms == 0 {
            self.ack_timeout_ms = 1;
        }
        if self.attach_ttl_ms == 0 {
            self.attach_ttl_ms = 1;
        }
        self
    }
}

#[derive(Clone, Copy, Debug)]
#[allow(dead_code)]
struct DesiredState {
    version: u32,
    seq: u32,
    mode: u32,
    gain_millidb: i32,
    lease_ms: u32,
    flags: u32,
    published_qpc: i64,
}

#[derive(Clone, Copy, Debug)]
#[allow(dead_code)]
struct PublishedRecord {
    mode: u32,
    gain_millidb: i32,
    flags: u32,
}

#[derive(Clone, Debug)]
struct Armed {
    request_id: String,
    version: u32,
    seq: u32,
    expected_mode: u32,
    clear: bool,
}

#[derive(Clone, Copy, Debug)]
#[allow(dead_code)]
struct Observation {
    actual: ActualBlock,
    loaded: bool,
    fresh: bool,
    attached: bool,
    lease_active: bool,
    emergency_latched: bool,
    fault: bool,
    reason: Option<&'static str>,
}

/// host-apo 状态机：单写 desired、读 actual、事务与回执。
pub struct ApoHost {
    session_id: String,
    output_id: String,
    session: u64,
    shared: ApoShared,
    store: TransactionStore,
    config: ApoConfig,
    version_counter: u32,
    desired: DesiredState,
    history: BTreeMap<u32, PublishedRecord>,
    pending: Option<Armed>,
    observable: Observation,
    last_actual_seq: u32,
    callbacks: u64,
    logical_frame: u64,
    last_applied_frame: u64,
    frame_generation: u64,
    frame_offset: u64,
    closed: bool,
}

fn session_number(session_id: &str) -> u64 {
    // FNV-1a 64；sessionId 为随机 32 位十六进制，|1 保证非 0 且变化时旧会话租约作废。
    let mut hash = 0xcbf2_9ce4_8422_2325u64;
    for byte in session_id.bytes() {
        hash ^= u64::from(byte);
        hash = hash.wrapping_mul(0x0000_0100_0000_01b3);
    }
    hash | 1
}

fn empty_observation() -> Observation {
    Observation {
        actual: ActualBlock::default(),
        loaded: false,
        fresh: false,
        attached: false,
        lease_active: false,
        emergency_latched: false,
        fault: false,
        reason: Some("APO_NOT_LOADED"),
    }
}

impl ApoHost {
    /// 生产入口：共享内存名按环境变量覆盖规则解析。
    pub fn open(session_id: &str, output_id: &str) -> Result<Self> {
        Self::open_with(session_id, output_id, None, ApoConfig::default())
    }

    /// 显式指定共享内存名与配置（单测/离线联调用）。None 时读取环境变量或默认名。
    pub fn open_with(
        session_id: &str,
        output_id: &str,
        shm_name: Option<&str>,
        config: ApoConfig,
    ) -> Result<Self> {
        if !valid_endpoint(output_id) {
            return Err(Fault::InvalidParam);
        }
        let config = config.normalized();
        let mut initial = BTreeMap::new();
        initial.insert(APO_PARAM_EQ_ON.to_string(), 0.0);
        initial.insert(APO_PARAM_EQ_GAIN_DB.to_string(), 0.0);
        let store =
            TransactionStore::with_audio_config(session_id, EPOCH, "main", NOMINAL_RATE, initial)?;
        let name = shm_name
            .map(str::to_owned)
            .filter(|v| !v.is_empty())
            .or_else(|| std::env::var(AL_APO_SHM_ENV).ok().filter(|v| !v.is_empty()))
            .unwrap_or_else(|| AL_APO_SHM_NAME.to_owned());
        let shared = ApoShared::create(&name)?;
        let session = session_number(session_id);
        let now = qpc_now();
        let mut host = Self {
            session_id: session_id.to_owned(),
            output_id: output_id.to_owned(),
            session,
            shared,
            store,
            config,
            version_counter: 0,
            desired: DesiredState {
                version: 0,
                seq: 0,
                mode: AL_APO_MODE_PASSTHROUGH,
                gain_millidb: 0,
                lease_ms: config.lease_ms,
                flags: 0,
                published_qpc: now,
            },
            history: BTreeMap::new(),
            pending: None,
            observable: empty_observation(),
            last_actual_seq: 0,
            callbacks: 1,
            logical_frame: 0,
            last_applied_frame: 0,
            frame_generation: 0,
            frame_offset: 0,
            closed: false,
        };
        // 初始直通会话：组件看到新 session 会作废旧租约并回到直通；已锁存的紧急静音不解除。
        publish_checked(
            &mut host.shared,
            host.session,
            &mut host.version_counter,
            &mut host.desired,
            &mut host.history,
            AL_APO_MODE_PASSTHROUGH,
            0,
            config.lease_ms,
            0,
            now,
        )?;
        Ok(host)
    }

    pub fn enabled(&self) -> Vec<&'static str> {
        APO_PARAMS.to_vec()
    }

    pub fn epoch(&self) -> u64 {
        EPOCH
    }

    pub fn revision(&self) -> u64 {
        self.store.revision()
    }

    pub fn pending(&self) -> bool {
        self.pending.is_some()
    }

    pub fn config(&self) -> ApoConfig {
        self.config
    }

    fn observe(&mut self, now: i64) -> Observation {
        let actual = self.shared.read_actual().unwrap_or_default();
        if actual.seq != self.last_actual_seq {
            self.last_actual_seq = actual.seq;
            if actual.seq != 0 {
                self.callbacks = self.callbacks.saturating_add(1);
            }
        }
        let loaded = actual.flags & AL_APO_ACTUAL_FLAG_SHARED_ATTACHED != 0
            && actual.generation != 0
            && actual.lock_generation > 0;
        let ttl = ms_ticks(self.config.attach_ttl_ms);
        let fresh = loaded && actual.qpc != 0 && now.saturating_sub(actual.qpc) <= ttl;
        let fault = actual.flags & AL_APO_ACTUAL_FLAG_FAULT != 0;
        let attached = loaded && fresh && !fault;
        let reason = if fault {
            Some("APO_FAULT")
        } else if !loaded {
            Some("APO_NOT_LOADED")
        } else if !fresh {
            Some("APO_IDLE")
        } else {
            None
        };
        let emergency_latched = actual.flags & AL_APO_ACTUAL_FLAG_EMERGENCY_LATCHED != 0
            || actual.mode == AL_APO_MODE_MUTE;
        let lease_active = actual.mode == AL_APO_MODE_PEAK_EQ
            && actual.deadline_qpc != 0
            && actual.deadline_qpc > now
            && actual.flags & AL_APO_ACTUAL_FLAG_LEASE_ACTIVE != 0;
        if loaded {
            if actual.generation != self.frame_generation {
                // 组件重新实例化后 processed 归零；用会话内逻辑帧偏移保持回执帧单调。
                self.frame_offset = if self.frame_generation == 0 {
                    0
                } else {
                    self.logical_frame.max(self.last_applied_frame)
                };
                self.frame_generation = actual.generation;
            }
            let mapped = self.frame_offset.saturating_add(actual.processed);
            if mapped > self.logical_frame {
                self.logical_frame = mapped;
            }
        }
        let obs = Observation {
            actual,
            loaded,
            fresh,
            attached,
            lease_active,
            emergency_latched,
            fault,
            reason,
        };
        self.observable = obs;
        obs
    }

    fn actual_gain_db(&self, obs: &Observation) -> f64 {
        if obs.actual.version == 0 {
            return 0.0;
        }
        let millidb = self
            .history
            .get(&obs.actual.version)
            .map(|record| record.gain_millidb)
            .or_else(|| {
                (obs.actual.version == self.desired.version).then_some(self.desired.gain_millidb)
            })
            .unwrap_or(0);
        f64::from(millidb) / 1000.0
    }

    fn apo_json(&self, obs: &Observation) -> Value {
        json!({
            "attached": obs.attached,
            "reasonCode": obs.reason,
            "componentPid": obs.actual.pid,
            "generation": obs.actual.generation.to_string(),
            "lockGeneration": obs.actual.lock_generation,
            "actualVersion": obs.actual.version,
            "desiredVersion": self.desired.version,
            "actualMode": obs.actual.mode,
            "desiredMode": self.desired.mode,
            "desiredGainDb": f64::from(self.desired.gain_millidb) / 1000.0,
            "actualGainDb": self.actual_gain_db(obs),
            "actualFrame": obs.actual.frame.to_string(),
            "actualProcessed": obs.actual.processed.to_string(),
            "leaseActive": obs.lease_active,
            "emergencyLatched": obs.emergency_latched,
            "fault": obs.fault,
            "sampleRate": if obs.loaded { obs.actual.sample_rate } else { 0 },
            "channels": if obs.loaded { obs.actual.channels } else { 0 },
        })
    }

    /// 当前组件观测（供命令回执附加）。
    pub fn observation_json(&mut self) -> Value {
        let obs = self.observe(qpc_now());
        self.apo_json(&obs)
    }

    /// 完整快照：参数只反映组件已确认生效的值；未接入时 attached=false 且 reasonCode 明确。
    pub fn snapshot_json(&mut self) -> Value {
        let obs = self.observe(qpc_now());
        json!({
            "state": "running",
            "mode": "apo",
            "sessionId": self.session_id,
            "epoch": EPOCH,
            "channelId": "main",
            "revision": self.store.revision(),
            "params": self.store.values(),
            "rate": NOMINAL_RATE,
            "periodFrames": 0,
            "bufferFrames": 0,
            "outputId": self.output_id,
            "inputId": Value::Null,
            "frame": self.logical_frame.to_string(),
            "callbacks": self.callbacks,
            "emergency": obs.emergency_latched,
            "apo": self.apo_json(&obs),
        })
    }

    /// 提交事务：只校验并发布 desired，返回 accepted；实际生效回执由 `poll` 在组件回写匹配后给出。
    pub fn submit(&mut self, command: Command) -> Result<TransactionReceipt> {
        let now = qpc_now();
        let obs = self.observe(now);
        let request_id = command.request_id.clone();
        let lease_ms = self.config.lease_ms;
        let attached = obs.attached;
        let emergency = obs.emergency_latched || self.desired.mode == AL_APO_MODE_MUTE;
        let Self {
            store,
            shared,
            session,
            desired,
            history,
            pending,
            version_counter,
            ..
        } = self;
        let receipt = store.prepare_with(command, |next_values, edits| {
            if edits.keys().any(|id| !APO_PARAMS.contains(&id.as_str())) {
                return Err(Fault::Unsupported);
            }
            if !attached {
                return Err(Fault::Unsupported);
            }
            if emergency {
                return Err(Fault::RevisionConflict);
            }
            let eq_on = next_values.get(APO_PARAM_EQ_ON).copied().unwrap_or(0.0) == 1.0;
            let gain_db = next_values
                .get(APO_PARAM_EQ_GAIN_DB)
                .copied()
                .unwrap_or(0.0);
            if !gain_db.is_finite() {
                return Err(Fault::InvalidParam);
            }
            let gain_millidb = (gain_db * 1000.0).round() as i32;
            let mode = if eq_on {
                AL_APO_MODE_PEAK_EQ
            } else {
                AL_APO_MODE_PASSTHROUGH
            };
            let (version, seq) = publish_checked(
                shared,
                *session,
                version_counter,
                desired,
                history,
                mode,
                gain_millidb,
                lease_ms,
                0,
                now,
            )?;
            *pending = Some(Armed {
                request_id: request_id.clone(),
                version,
                seq,
                expected_mode: mode,
                clear: false,
            });
            Ok(())
        })?;
        Ok(receipt)
    }

    fn ack_matches(obs: &Observation, armed: &Armed) -> bool {
        obs.attached
            && obs.actual.version == armed.version
            && obs.actual.ack_desired_seq == armed.seq
            && obs.actual.mode == armed.expected_mode
            && (!armed.clear || obs.actual.flags & AL_APO_ACTUAL_FLAG_EMERGENCY_LATCHED == 0)
            && obs.actual.generation != 0
            && obs.actual.lock_generation > 0
            && matches!(obs.actual.sample_rate, 44_100 | 48_000 | 96_000)
            && matches!(obs.actual.channels, 1 | 2)
    }

    /// 轮询：处理待生效事务回执与租约续期。返回含实际观测字段的回执（仅在组件确认后）。
    pub fn poll(&mut self) -> Result<Option<Value>> {
        let now = qpc_now();
        let obs = self.observe(now);
        if let Some(armed) = self.pending.clone() {
            if Self::ack_matches(&obs, &armed) {
                let frame = self
                    .logical_frame
                    .max(self.last_applied_frame.saturating_add(1));
                // 只有组件实际回写了匹配的版本/序号/模式，才推进事务与参数。
                match self.store.apply_audio_block(&armed.request_id, frame) {
                    Ok(receipt) => {
                        self.pending = None;
                        self.last_applied_frame = frame;
                        self.logical_frame = self.logical_frame.max(frame);
                        let mut value =
                            serde_json::to_value(&receipt).map_err(|_| Fault::Internal)?;
                        value["apo"] = self.apo_json(&obs);
                        return Ok(Some(value));
                    }
                    Err(Fault::RevisionConflict) => {
                        // 事务槽已不复存在（例如被显式取消），丢弃本次武装等待后续命令。
                        self.pending = None;
                    }
                    Err(error) => return Err(error),
                }
            }
        }
        if self.pending.is_none()
            && self.config.renew_ms > 0
            && self.desired.mode == AL_APO_MODE_PEAK_EQ
            && obs.attached
        {
            let elapsed = now.saturating_sub(self.desired.published_qpc);
            if elapsed >= ms_ticks(self.config.renew_ms) {
                // 续租用新版本，从不携带解除静音标志。
                let mode = self.desired.mode;
                let gain_millidb = self.desired.gain_millidb;
                let lease_ms = self.config.lease_ms;
                publish_checked(
                    &mut self.shared,
                    self.session,
                    &mut self.version_counter,
                    &mut self.desired,
                    &mut self.history,
                    mode,
                    gain_millidb,
                    lease_ms,
                    0,
                    now,
                )?;
            }
        }
        Ok(None)
    }

    /// 紧急静音：发布 mode=2，等待组件实际回写确认。不携带解除标志。
    pub fn emergency_mute(&mut self) -> Result<u64> {
        let now = qpc_now();
        let obs = self.observe(now);
        if !obs.attached {
            return Err(Fault::Unsupported);
        }
        if obs.emergency_latched {
            return Ok(self.logical_frame);
        }
        if self.pending.take().is_some() {
            self.store.abort_pending();
        }
        let lease_ms = self.config.lease_ms;
        let (version, seq) = publish_checked(
            &mut self.shared,
            self.session,
            &mut self.version_counter,
            &mut self.desired,
            &mut self.history,
            AL_APO_MODE_MUTE,
            0,
            lease_ms,
            0,
            now,
        )?;
        let deadline = Instant::now() + Duration::from_millis(self.config.ack_timeout_ms);
        loop {
            let observed = self.observe(qpc_now());
            if observed.attached
                && observed.emergency_latched
                && observed.actual.version == version
                && observed.actual.ack_desired_seq == seq
                && observed.actual.mode == AL_APO_MODE_MUTE
            {
                return Ok(self.logical_frame);
            }
            if Instant::now() >= deadline {
                return Err(Fault::Timeout);
            }
            std::thread::sleep(Duration::from_millis(1));
        }
    }

    /// 显式确认解除紧急静音：必须显式传入 confirm=true，且只在此处携带解除标志。
    pub fn clear_emergency_mute(&mut self, confirm: bool) -> Result<u64> {
        if !confirm {
            return Err(Fault::InvalidParam);
        }
        let now = qpc_now();
        let obs = self.observe(now);
        if !obs.attached {
            return Err(Fault::Unsupported);
        }
        if !obs.emergency_latched {
            return Err(Fault::RevisionConflict);
        }
        let eq_on = self
            .store
            .values()
            .get(APO_PARAM_EQ_ON)
            .copied()
            .unwrap_or(0.0)
            == 1.0;
        let gain_db = self
            .store
            .values()
            .get(APO_PARAM_EQ_GAIN_DB)
            .copied()
            .unwrap_or(0.0);
        let gain_millidb = (gain_db * 1000.0).round() as i32;
        let mode = if eq_on {
            AL_APO_MODE_PEAK_EQ
        } else {
            AL_APO_MODE_PASSTHROUGH
        };
        if self.pending.take().is_some() {
            self.store.abort_pending();
        }
        let lease_ms = self.config.lease_ms;
        // 唯一的解除路径：显式确认 + AL_APO_CTRL_FLAG_CLEAR_EMERGENCY_MUTE + 非静音模式。
        let (version, seq) = publish_checked(
            &mut self.shared,
            self.session,
            &mut self.version_counter,
            &mut self.desired,
            &mut self.history,
            mode,
            gain_millidb,
            lease_ms,
            AL_APO_CTRL_FLAG_CLEAR_EMERGENCY_MUTE,
            now,
        )?;
        let deadline = Instant::now() + Duration::from_millis(self.config.ack_timeout_ms);
        loop {
            let observed = self.observe(qpc_now());
            if observed.attached
                && !observed.emergency_latched
                && observed.actual.version == version
                && observed.actual.ack_desired_seq == seq
                && observed.actual.mode == mode
                && observed.actual.flags & AL_APO_ACTUAL_FLAG_EMERGENCY_LATCHED == 0
            {
                return Ok(self.logical_frame);
            }
            if Instant::now() >= deadline {
                return Err(Fault::Timeout);
            }
            std::thread::sleep(Duration::from_millis(1));
        }
    }

    /// 正常关闭：非静音时发布直通（不带解除标志）；紧急静音保持锁存。
    pub fn shutdown(&mut self) -> u64 {
        if self.closed {
            return self.logical_frame;
        }
        self.closed = true;
        let now = qpc_now();
        let _ = self.observe(now);
        if self.desired.mode != AL_APO_MODE_MUTE {
            let lease_ms = self.config.lease_ms;
            let _ = publish_checked(
                &mut self.shared,
                self.session,
                &mut self.version_counter,
                &mut self.desired,
                &mut self.history,
                AL_APO_MODE_PASSTHROUGH,
                0,
                lease_ms,
                0,
                now,
            );
        }
        self.logical_frame
    }

    #[cfg(test)]
    fn block_ptr(&self) -> *mut SharedBlock {
        self.shared.ptr
    }

    #[cfg(test)]
    fn raw_publish_for_test(
        &mut self,
        mode: u32,
        gain_millidb: i32,
        lease_ms: u32,
        flags: u32,
    ) -> Result<u32> {
        let now = qpc_now();
        publish_checked(
            &mut self.shared,
            self.session,
            &mut self.version_counter,
            &mut self.desired,
            &mut self.history,
            mode,
            gain_millidb,
            lease_ms,
            flags,
            now,
        )
        .map(|(version, _)| version)
    }
}

impl Drop for ApoHost {
    fn drop(&mut self) {
        let _ = self.shutdown();
    }
}

// 发布事务需要同时校验共享块、会话与版本历史，并原子更新期望状态与历史；
// 参数均为宿主内部状态，保持显式传递便于核对回执与回滚路径。
#[allow(clippy::too_many_arguments)]
fn publish_checked(
    shared: &mut ApoShared,
    session: u64,
    version_counter: &mut u32,
    desired: &mut DesiredState,
    history: &mut BTreeMap<u32, PublishedRecord>,
    mode: u32,
    gain_millidb: i32,
    lease_ms: u32,
    flags: u32,
    now: i64,
) -> Result<(u32, u32)> {
    if mode > AL_APO_MODE_MUTE
        || !(AL_APO_GAIN_MIN_MILLIDB..=AL_APO_GAIN_MAX_MILLIDB).contains(&gain_millidb)
        || !(AL_APO_LEASE_MIN_MS..=AL_APO_LEASE_MAX_MS).contains(&lease_ms)
        || flags & !AL_APO_CTRL_FLAG_KNOWN_MASK != 0
    {
        return Err(Fault::InvalidParam);
    }
    let version = version_counter.checked_add(1).ok_or(Fault::Internal)?;
    let seq = shared.publish(session, version, mode, gain_millidb, lease_ms, flags);
    *version_counter = version;
    *desired = DesiredState {
        version,
        seq,
        mode,
        gain_millidb,
        lease_ms,
        flags,
        published_qpc: now,
    };
    history.insert(
        version,
        PublishedRecord {
            mode,
            gain_millidb,
            flags,
        },
    );
    while history.len() > HISTORY_LIMIT {
        if let Some(oldest) = history.keys().next().copied() {
            history.remove(&oldest);
        } else {
            break;
        }
    }
    Ok((version, seq))
}

fn valid_endpoint(id: &str) -> bool {
    id.len() == 64
        && id
            .bytes()
            .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::transaction::{CommandArgs, Edit};

    fn unique_name(tag: &str) -> String {
        format!(
            "Local\\AudioLens.ApoEngineTest.{tag}.{}.{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        )
    }

    fn command(id: &str, revision: u64, edits: Vec<(&str, f64)>) -> Command {
        Command {
            version: 1,
            request_id: id.into(),
            session_id: "a".repeat(32),
            epoch: 1,
            base_revision: revision,
            operation: "applyTransaction".into(),
            args: CommandArgs {
                edits: edits
                    .into_iter()
                    .map(|(param, value)| Edit {
                        channel_id: "main".into(),
                        param: param.into(),
                        value,
                    })
                    .collect(),
            },
        }
    }

    fn host(tag: &str, config: ApoConfig) -> (ApoHost, String) {
        let name = unique_name(tag);
        let session = "a".repeat(32);
        let output = "b".repeat(64);
        let host = ApoHost::open_with(&session, &output, Some(&name), config).unwrap();
        (host, name)
    }

    /// 最小模拟组件：按 control.h/rt.rs 的语义消费 desired 并回写 actual。
    struct FakeComponent {
        ptr: *mut SharedBlock,
        session: u64,
        seen_seq: u32,
        applied_version: u32,
        mode: u32,
        gain_db: f32,
        emergency: bool,
        ack_seq: u32,
        receipt_frame: u64,
        processed: u64,
        deadline_qpc: i64,
        generation: u64,
        lock_generation: u32,
        fault: bool,
        writeback_interval: u64,
    }

    impl FakeComponent {
        fn new(ptr: *mut SharedBlock) -> Self {
            Self {
                ptr,
                session: 0,
                seen_seq: 0,
                applied_version: 0,
                mode: 0,
                gain_db: 0.0,
                emergency: false,
                ack_seq: 0,
                receipt_frame: 0,
                processed: 0,
                deadline_qpc: 0,
                generation: 0x1234_0000_0001,
                lock_generation: 1,
                fault: false,
                writeback_interval: 1,
            }
        }

        fn block(&mut self, frames: u64, now: i64) {
            // SAFETY: 测试通过宿主持有的同进程映射地址模拟组件。
            let desired = read_desired(self.ptr);
            if let Some(snap) = desired {
                if snap.session != 0 && snap.session != self.session {
                    self.session = snap.session;
                    self.seen_seq = 0;
                    self.applied_version = 0;
                    if !self.emergency {
                        self.mode = AL_APO_MODE_PASSTHROUGH;
                        self.deadline_qpc = 0;
                    }
                }
                if snap.seq != self.seen_seq {
                    self.seen_seq = snap.seq;
                    let gain_db = snap.gain_millidb as f32 / 1000.0;
                    let valid = snap.flags & !AL_APO_CTRL_FLAG_KNOWN_MASK == 0
                        && snap.version > 0
                        && snap.mode <= AL_APO_MODE_MUTE
                        && gain_db.is_finite()
                        && (-12.0..=12.0).contains(&gain_db)
                        && (AL_APO_LEASE_MIN_MS..=AL_APO_LEASE_MAX_MS).contains(&snap.lease_ms);
                    if valid {
                        if snap.version > self.applied_version {
                            let is_mute = snap.mode == AL_APO_MODE_MUTE;
                            let may_clear =
                                !is_mute && snap.flags & AL_APO_CTRL_FLAG_CLEAR_EMERGENCY_MUTE != 0;
                            let effective = if is_mute {
                                self.emergency = true;
                                AL_APO_MODE_MUTE
                            } else if self.emergency && !may_clear {
                                AL_APO_MODE_MUTE
                            } else {
                                if may_clear {
                                    self.emergency = false;
                                }
                                snap.mode
                            };
                            self.applied_version = snap.version;
                            self.mode = effective;
                            if effective != AL_APO_MODE_MUTE {
                                self.gain_db = gain_db;
                                self.deadline_qpc =
                                    if effective == AL_APO_MODE_PEAK_EQ && snap.lease_ms > 0 {
                                        now + ms_ticks(u64::from(snap.lease_ms))
                                    } else {
                                        0
                                    };
                            } else {
                                self.deadline_qpc = 0;
                            }
                            self.ack_seq = snap.seq;
                            self.receipt_frame = self.receipt_frame.max(self.processed);
                        }
                    } else {
                        self.fault = true;
                    }
                }
            }
            if self.mode == AL_APO_MODE_PEAK_EQ
                && self.deadline_qpc != 0
                && now >= self.deadline_qpc
            {
                self.deadline_qpc = 0;
                self.mode = AL_APO_MODE_PASSTHROUGH;
            }
            self.processed = self.processed.saturating_add(frames);
            if self.processed % self.writeback_interval == 0 {
                self.publish(now);
            }
        }

        fn publish(&self, now: i64) {
            let mut flags = AL_APO_ACTUAL_FLAG_SHARED_ATTACHED;
            if self.deadline_qpc > now {
                flags |= AL_APO_ACTUAL_FLAG_LEASE_ACTIVE;
            }
            if self.emergency {
                flags |= AL_APO_ACTUAL_FLAG_EMERGENCY_LATCHED;
            }
            if self.fault {
                flags |= AL_APO_ACTUAL_FLAG_FAULT;
            }
            let actual = ActualBlock {
                ack_desired_seq: self.ack_seq,
                version: self.applied_version,
                mode: self.mode,
                flags,
                frame: self.receipt_frame,
                processed: self.processed,
                generation: self.generation,
                lock_generation: self.lock_generation,
                deadline_qpc: self.deadline_qpc,
                pid: std::process::id(),
                sample_rate: 48_000,
                channels: 2,
                ..ActualBlock::default()
            };
            // SAFETY: ptr 为宿主映射地址，组件与宿主同进程单线程交替调用。
            write_actual(self.ptr, &actual, now);
        }
    }

    fn spawn_fake(host: &ApoHost) -> FakeComponent {
        FakeComponent::new(host.block_ptr())
    }

    #[test]
    fn invalid_or_unsupported_commands_leave_state_unchanged() {
        let (mut host, _name) = host("invalid", ApoConfig::default());
        let before = host.snapshot_json();
        assert_eq!(before["apo"]["attached"], false);
        assert_eq!(before["apo"]["reasonCode"], "APO_NOT_LOADED");
        for (id, edits, expected) in [
            (
                "bad-gain",
                vec![(APO_PARAM_EQ_GAIN_DB, 12.1)],
                Fault::InvalidParam,
            ),
            (
                "bad-step",
                vec![(APO_PARAM_EQ_GAIN_DB, 0.05)],
                Fault::InvalidParam,
            ),
            ("bad-on", vec![(APO_PARAM_EQ_ON, 2.0)], Fault::InvalidParam),
            ("unknown", vec![("nope", 0.0)], Fault::InvalidParam),
            ("foreign", vec![("bass", 3.0)], Fault::Unsupported),
            ("valid", vec![(APO_PARAM_EQ_ON, 1.0)], Fault::Unsupported),
        ] {
            assert_eq!(
                host.submit(command(id, 0, edits)).unwrap_err(),
                expected,
                "{id}"
            );
        }
        let after = host.snapshot_json();
        assert_eq!(after["revision"], 0);
        assert_eq!(after["params"], before["params"]);
        assert_eq!(after["frame"], "0");
        assert_eq!(
            after["apo"]["desiredVersion"],
            before["apo"]["desiredVersion"]
        );
        assert_eq!(after["apo"]["desiredVersion"], 1);
        // 未接入时紧急静音/解除均不成功，且明确确认缺失先按非法参数拒绝。
        assert_eq!(host.emergency_mute().unwrap_err(), Fault::Unsupported);
        assert_eq!(
            host.clear_emergency_mute(false).unwrap_err(),
            Fault::InvalidParam
        );
        assert_eq!(
            host.clear_emergency_mute(true).unwrap_err(),
            Fault::Unsupported
        );
    }

    #[test]
    fn raw_publish_validates_fields_without_mutating_version() {
        let (mut host, _name) = host("publish-check", ApoConfig::default());
        let before = host.snapshot_json()["apo"]["desiredVersion"].clone();
        for (mode, gain, lease, flags) in [
            (3, 0, 100, 0),
            (1, 12_001, 100, 0),
            (1, -12_001, 100, 0),
            (1, 0, 0, 0),
            (1, 0, 5_001, 0),
            (1, 0, 100, 2),
        ] {
            assert_eq!(
                host.raw_publish_for_test(mode, gain, lease, flags)
                    .unwrap_err(),
                Fault::InvalidParam
            );
        }
        assert_eq!(host.snapshot_json()["apo"]["desiredVersion"], before);
        assert_eq!(
            host.raw_publish_for_test(AL_APO_MODE_PEAK_EQ, 6000, 100, 0)
                .unwrap(),
            2
        );
    }

    #[test]
    fn receipt_requires_matching_actual_writeback_and_stays_accepted_until_then() {
        let config = ApoConfig {
            lease_ms: 500,
            renew_ms: 0,
            ack_timeout_ms: 200,
            attach_ttl_ms: 500,
        };
        let (mut host, _name) = host("receipt", config);
        let mut component = spawn_fake(&host);
        let now = qpc_now();
        component.block(480, now);
        let snap = host.snapshot_json();
        assert_eq!(snap["apo"]["attached"], true);
        assert_eq!(snap["apo"]["reasonCode"], Value::Null);
        assert_eq!(snap["frame"], "480");

        let accepted = host
            .submit(command(
                "one",
                0,
                vec![(APO_PARAM_EQ_ON, 1.0), (APO_PARAM_EQ_GAIN_DB, 6.0)],
            ))
            .unwrap();
        assert!(matches!(accepted, TransactionReceipt::Accepted(_)));
        // 宿主接收命令不等于生效：组件尚未处理时快照与版本保持不变，也没有回执。
        assert!(host.poll().unwrap().is_none());
        let pending_snap = host.snapshot_json();
        assert_eq!(pending_snap["revision"], 0);
        assert_eq!(pending_snap["params"][APO_PARAM_EQ_ON], 0.0);
        assert_eq!(pending_snap["apo"]["attached"], true);

        let wanted_version = host.snapshot_json()["apo"]["desiredVersion"]
            .as_u64()
            .unwrap() as u32;
        // 回执版本不匹配、序号不匹配或模式不匹配都不能作为生效回执。
        let base = ActualBlock {
            ack_desired_seq: 0,
            version: wanted_version.wrapping_sub(0),
            mode: AL_APO_MODE_PEAK_EQ,
            flags: AL_APO_ACTUAL_FLAG_SHARED_ATTACHED | AL_APO_ACTUAL_FLAG_LEASE_ACTIVE,
            frame: 0,
            processed: 480,
            generation: component.generation,
            lock_generation: 1,
            deadline_qpc: qpc_now() + ms_ticks(500),
            pid: std::process::id(),
            sample_rate: 48_000,
            channels: 2,
            ..ActualBlock::default()
        };
        let desired = host.shared.read_desired().unwrap();
        host.shared.write_actual_for_test(
            &ActualBlock {
                ack_desired_seq: desired.seq.wrapping_add(2),
                ..base
            },
            qpc_now(),
        );
        assert!(host.poll().unwrap().is_none());
        host.shared.write_actual_for_test(
            &ActualBlock {
                ack_desired_seq: desired.seq,
                mode: AL_APO_MODE_PASSTHROUGH,
                ..base
            },
            qpc_now(),
        );
        assert!(host.poll().unwrap().is_none());

        // 组件真实回写后生成回执，参数与版本才推进。
        let now = qpc_now();
        component.block(480, now);
        let receipt = host.poll().unwrap().expect("acknowledged receipt");
        assert_eq!(receipt["status"], "applied");
        assert_eq!(receipt["revision"], 1);
        assert_eq!(receipt["effectiveValues"][APO_PARAM_EQ_ON], 1.0);
        assert_eq!(receipt["effectiveValues"][APO_PARAM_EQ_GAIN_DB], 6.0);
        assert_eq!(receipt["apo"]["attached"], true);
        assert_eq!(receipt["apo"]["actualVersion"], wanted_version);
        assert_eq!(receipt["apo"]["desiredVersion"], wanted_version);
        assert_eq!(receipt["apo"]["actualMode"], 1);
        assert_eq!(receipt["apo"]["actualGainDb"], 6.0);
        assert_eq!(
            receipt["apo"]["generation"],
            component.generation.to_string()
        );
        assert_eq!(receipt["apo"]["sampleRate"], 48_000);
        assert_eq!(receipt["apo"]["channels"], 2);
        assert!(receipt["apo"]["leaseActive"].as_bool().unwrap());
        assert_eq!(receipt["appliedFrame"], "960");
        let after = host.snapshot_json();
        assert_eq!(after["revision"], 1);
        assert_eq!(after["params"][APO_PARAM_EQ_ON], 1.0);
        assert_eq!(after["params"][APO_PARAM_EQ_GAIN_DB], 6.0);
        assert_eq!(after["frame"], "960");
    }

    #[test]
    fn lease_is_renewed_with_new_version_and_never_carries_clear_flag() {
        let config = ApoConfig {
            lease_ms: 120,
            renew_ms: 30,
            ack_timeout_ms: 200,
            attach_ttl_ms: 500,
        };
        let (mut host, _name) = host("renew", config);
        let mut component = spawn_fake(&host);
        component.block(480, qpc_now());
        host.submit(command(
            "eq",
            0,
            vec![(APO_PARAM_EQ_ON, 1.0), (APO_PARAM_EQ_GAIN_DB, 3.0)],
        ))
        .unwrap();
        component.block(480, qpc_now());
        assert!(host.poll().unwrap().is_some());
        let used = host.shared.read_desired().unwrap();
        assert_eq!(used.version, 2);
        assert_eq!(used.flags, 0);
        assert_eq!(host.snapshot_json()["frame"], "960");

        std::thread::sleep(Duration::from_millis(45));
        assert!(host.poll().unwrap().is_none());
        let renewed = host.shared.read_desired().unwrap();
        assert_eq!(renewed.version, 3);
        assert_eq!(renewed.mode, AL_APO_MODE_PEAK_EQ);
        assert_eq!(renewed.gain_millidb, 3000);
        assert_eq!(renewed.flags, 0);
        // 续租发布后实际帧只在组件回写后推进，宿主时钟不冒充组件帧。
        assert_eq!(host.snapshot_json()["frame"], "960");

        component.block(480, qpc_now());
        let snap = host.snapshot_json();
        assert_eq!(snap["frame"], "1440");
        assert_eq!(snap["apo"]["actualVersion"], 3);
        assert_eq!(snap["apo"]["desiredVersion"], 3);
        assert_eq!(snap["apo"]["actualMode"], 1);
        assert_eq!(snap["apo"]["actualGainDb"], 3.0);
        assert_eq!(snap["apo"]["leaseActive"], true);
    }

    #[test]
    fn emergency_mute_latches_without_auto_clear_and_only_explicit_confirm_clears() {
        let config = ApoConfig {
            lease_ms: 200,
            renew_ms: 20,
            ack_timeout_ms: 300,
            attach_ttl_ms: 500,
        };
        let (mut host, _name) = host("mute", config);
        let mut component = spawn_fake(&host);
        component.block(480, qpc_now());
        host.submit(command(
            "eq",
            0,
            vec![(APO_PARAM_EQ_ON, 1.0), (APO_PARAM_EQ_GAIN_DB, 4.0)],
        ))
        .unwrap();
        component.block(480, qpc_now());
        assert!(host.poll().unwrap().is_some());
        assert_eq!(host.shared.read_desired().unwrap().flags, 0);

        // 自发续租不带解除标志；组件紧急静音后锁存。
        std::thread::sleep(Duration::from_millis(30));
        host.poll().unwrap();
        assert_eq!(host.shared.read_desired().unwrap().flags, 0);
        let (done, finished) = std::sync::mpsc::channel();
        let host_thread = std::thread::spawn(move || {
            let result = host.emergency_mute();
            done.send(()).ok();
            (host, result)
        });
        // 模拟组件持续处理块直到看到静音命令。
        let mut host = {
            let deadline = Instant::now() + Duration::from_secs(2);
            loop {
                component.block(480, qpc_now());
                if finished.try_recv().is_ok() || Instant::now() >= deadline {
                    break;
                }
                std::thread::sleep(Duration::from_millis(1));
            }
            let (host, result) = host_thread.join().unwrap();
            assert!(result.unwrap() > 0);
            host
        };
        let snap = host.snapshot_json();
        assert_eq!(snap["emergency"], true);
        assert_eq!(snap["apo"]["actualMode"], 2);
        assert_eq!(snap["apo"]["emergencyLatched"], true);
        assert_eq!(host.shared.read_desired().unwrap().flags, 0);

        // 普通事务在锁存期间被拒绝且状态不变。
        let before = host.snapshot_json();
        assert_eq!(
            host.submit(command("while-muted", 1, vec![(APO_PARAM_EQ_ON, 0.0)]))
                .unwrap_err(),
            Fault::RevisionConflict
        );
        assert_eq!(host.snapshot_json()["revision"], before["revision"]);
        // 自动续租/普通发布不会解除锁存。
        for _ in 0..3 {
            component.block(480, qpc_now());
            host.poll().unwrap();
            assert_eq!(host.shared.read_desired().unwrap().flags, 0);
        }
        assert_eq!(host.snapshot_json()["apo"]["emergencyLatched"], true);

        // confirm=false 拒绝且不发布；confirm=true 才携带解除标志并恢复已确认参数。
        let version_before = host.shared.read_desired().unwrap().version;
        assert_eq!(
            host.clear_emergency_mute(false).unwrap_err(),
            Fault::InvalidParam
        );
        assert_eq!(host.shared.read_desired().unwrap().version, version_before);
        assert_eq!(host.shared.read_desired().unwrap().flags, 0);
        let (done, finished) = std::sync::mpsc::channel();
        let host_thread = std::thread::spawn(move || {
            let result = host.clear_emergency_mute(true);
            done.send(()).ok();
            (host, result)
        });
        let mut host = {
            let deadline = Instant::now() + Duration::from_secs(2);
            loop {
                component.block(480, qpc_now());
                if finished.try_recv().is_ok() || Instant::now() >= deadline {
                    break;
                }
                std::thread::sleep(Duration::from_millis(1));
            }
            let (host, result) = host_thread.join().unwrap();
            assert!(result.is_ok());
            host
        };
        let cleared = host.shared.read_desired().unwrap();
        assert_eq!(cleared.flags, AL_APO_CTRL_FLAG_CLEAR_EMERGENCY_MUTE);
        assert_eq!(cleared.mode, AL_APO_MODE_PEAK_EQ);
        assert_eq!(cleared.gain_millidb, 4000);
        let snap = host.snapshot_json();
        assert_eq!(snap["emergency"], false);
        assert_eq!(snap["apo"]["emergencyLatched"], false);
        assert_eq!(snap["apo"]["actualMode"], 1);
        assert_eq!(snap["apo"]["actualGainDb"], 4.0);

        // 后续普通续租再次回到 flags=0。
        std::thread::sleep(Duration::from_millis(30));
        host.poll().unwrap();
        let renewed = host.shared.read_desired().unwrap();
        assert_eq!(renewed.flags, 0);
        assert_eq!(renewed.mode, AL_APO_MODE_PEAK_EQ);
        assert!(renewed.version > cleared.version);

        // 正常关闭发布直通（不带解除标志），不会触碰已解除的状态。
        let frame = host.shutdown();
        assert!(frame > 0);
        let stopped = host.shared.read_desired().unwrap();
        assert_eq!(stopped.mode, AL_APO_MODE_PASSTHROUGH);
        assert_eq!(stopped.flags, 0);
    }

    #[test]
    fn stale_component_is_reported_not_attached() {
        let config = ApoConfig {
            lease_ms: 100,
            renew_ms: 0,
            ack_timeout_ms: 100,
            attach_ttl_ms: 20,
        };
        let (mut host, _name) = host("stale", config);
        let mut component = spawn_fake(&host);
        component.block(480, qpc_now());
        assert_eq!(host.snapshot_json()["apo"]["attached"], true);
        std::thread::sleep(Duration::from_millis(35));
        let snap = host.snapshot_json();
        assert_eq!(snap["apo"]["attached"], false);
        assert_eq!(snap["apo"]["reasonCode"], "APO_IDLE");
        assert_eq!(
            host.submit(command("late", 0, vec![(APO_PARAM_EQ_ON, 1.0)]))
                .unwrap_err(),
            Fault::Unsupported
        );
        assert_eq!(snap["revision"], 0);
    }
}
