//! 跨进程控制共享块（与 `control.h` 的 `AudioLensApoControlBlock` 逐字段对应，128 字节）
//! 以及命名共享内存挂接。实时侧只做原子读写，挂接只发生在非实时阶段。
use std::sync::atomic::{AtomicI32, AtomicI64, AtomicU32, AtomicU64, Ordering};
use std::sync::Mutex;
use windows::core::PCWSTR;
use windows::Win32::Foundation::{CloseHandle, HANDLE};
use windows::Win32::System::Memory::{
    MapViewOfFile, OpenFileMappingW, UnmapViewOfFile, FILE_MAP_READ, FILE_MAP_WRITE,
    MEMORY_MAPPED_VIEW_ADDRESS,
};
use windows::Win32::System::Performance::{QueryPerformanceCounter, QueryPerformanceFrequency};

/// 跨进程控制共享块魔数（ASCII "ALAP" 小端）。
pub const AL_APO_SHM_MAGIC: u32 = 0x414C_4150;
/// 共享块布局版本（v2 起包含锁定代次）。
pub const AL_APO_SHM_LAYOUT_VERSION: u32 = 2;
/// 共享块字节大小。
#[allow(dead_code)]
pub const AL_APO_SHM_SIZE: usize = 128;
/// 默认共享内存名。
pub const AL_APO_SHM_NAME: &str = "Local\\AudioLens.ApoControl.v1";
/// 可通过环境变量覆盖共享内存名（仅在非实时初始化阶段读取）。
pub const AL_APO_SHM_ENV: &str = "AUDIOLENS_APO_CONTROL_SHM";
/// 共享控制 desired_flags：显式解除已锁存的紧急静音。
/// 不带此标志的共享模式 0/1 无法解除紧急静音；同进程控制（AudioLensSetControl）
/// 发送非静音模式始终可解除。
pub const AL_APO_CTRL_FLAG_CLEAR_EMERGENCY_MUTE: u32 = 1;
/// 当前布局认识的 desired_flags 位；其他位视为非法命令。
pub const AL_APO_CTRL_FLAG_KNOWN_MASK: u32 = AL_APO_CTRL_FLAG_CLEAR_EMERGENCY_MUTE;

/// 跨进程控制共享块（与 `control.h` 的 `AudioLensApoControlBlock` 逐字段对应，128 字节）。
#[repr(C)]
pub struct SharedBlock {
    pub magic: AtomicU32,                // 0
    pub layout_version: AtomicU32,       // 4
    pub session: AtomicU64,              // 8
    pub desired_seq: AtomicU32,          // 16 奇数=写者更新中，偶数=稳定
    pub desired_version: AtomicU32,      // 20
    pub desired_mode: AtomicU32,         // 24
    pub desired_gain_millidb: AtomicI32, // 28
    pub lease_ms: AtomicU32,             // 32
    pub desired_flags: AtomicU32,        // 36 AL_APO_CTRL_FLAG_*
    pub desired_reserved: AtomicU64,     // 40 保留，必须为 0
    pub actual_seq: AtomicU32,           // 48 组件写者 seqlock
    pub ack_desired_seq: AtomicU32,      // 52 产生 actual_version 的 desired_seq
    pub actual_version: AtomicU32,       // 56
    pub actual_mode: AtomicU32,          // 60
    pub actual_frame: AtomicU64,         // 64 实际生效帧（相对当前锁定代次，从 0 计）
    pub actual_processed: AtomicU64,     // 72 已处理总帧数（跨锁定单调递增）
    pub actual_generation: AtomicU64,    // 80 加载代数 (pid<<32 | 实例序号)
    pub actual_deadline_qpc: AtomicI64,  // 88 租约截止 QPC，0 表示无租约
    pub actual_qpc: AtomicI64,           // 96 本次回写 QPC 时间戳
    pub actual_flags: AtomicU32,         // 104
    pub component_pid: AtomicU32,        // 108
    pub sample_rate: AtomicU32,          // 112
    pub channels: AtomicU32,             // 116
    /// 锁定代次：每次成功 LockForProcess 递增（从 1 开始，0 表示尚未锁定）。
    /// actual_frame 是相对当前锁定代次的帧号；actual_processed 跨锁定单调递增。
    pub actual_lock_generation: AtomicU32, // 120
    pub reserved2: AtomicU32,            // 124
}

const _: () = assert!(std::mem::size_of::<SharedBlock>() == AL_APO_SHM_SIZE);
const _: () = assert!(std::mem::align_of::<SharedBlock>() == 8);

impl SharedBlock {
    /// 创建零初始化的共享块（宿主创建映射页时即为全零）。
    #[allow(dead_code)]
    pub fn zeroed() -> Self {
        Self {
            magic: AtomicU32::new(0),
            layout_version: AtomicU32::new(0),
            session: AtomicU64::new(0),
            desired_seq: AtomicU32::new(0),
            desired_version: AtomicU32::new(0),
            desired_mode: AtomicU32::new(0),
            desired_gain_millidb: AtomicI32::new(0),
            lease_ms: AtomicU32::new(0),
            desired_flags: AtomicU32::new(0),
            desired_reserved: AtomicU64::new(0),
            actual_seq: AtomicU32::new(0),
            ack_desired_seq: AtomicU32::new(0),
            actual_version: AtomicU32::new(0),
            actual_mode: AtomicU32::new(0),
            actual_frame: AtomicU64::new(0),
            actual_processed: AtomicU64::new(0),
            actual_generation: AtomicU64::new(0),
            actual_deadline_qpc: AtomicI64::new(0),
            actual_qpc: AtomicI64::new(0),
            actual_flags: AtomicU32::new(0),
            component_pid: AtomicU32::new(0),
            sample_rate: AtomicU32::new(0),
            channels: AtomicU32::new(0),
            actual_lock_generation: AtomicU32::new(0),
            reserved2: AtomicU32::new(0),
        }
    }
}

/// 跨进程控制块的期望命令快照。
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct DesiredSnapshot {
    pub seq: u32,
    pub session: u64,
    pub version: u32,
    pub mode: u32,
    pub gain_millidb: i32,
    pub lease_ms: u32,
    pub flags: u32,
}

/// 组件回写给宿主的实际状态。
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct ActualSnapshot {
    pub ack_desired_seq: u32,
    pub version: u32,
    pub mode: u32,
    pub flags: u32,
    /// 相对当前锁定代次的首个生效帧（从 0 开始）。
    pub frame: u64,
    /// 跨锁定单调递增的已处理帧总数。
    pub processed: u64,
    /// 实例加载代数（pid << 32 | 实例序号）。
    pub generation: u64,
    /// 锁定代次（每次成功 LockForProcess 递增）。
    pub lock_generation: u32,
    pub deadline_qpc: i64,
    pub pid: u32,
    pub sample_rate: u32,
    pub channels: u32,
}

/// 宿主侧发布期望控制：单写者 + seqlock（desired_seq 奇数表示更新中）。
/// 版本必须严格递增由宿主保证；组件侧仍会校验。
#[allow(dead_code)]
pub fn host_publish_desired(
    block: &SharedBlock,
    session: u64,
    version: u32,
    mode: u32,
    gain_millidb: i32,
    lease_ms: u32,
    flags: u32,
) {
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
    block
        .desired_seq
        .store(even.wrapping_add(2), Ordering::Release);
}

/// 组件实时侧读取期望命令：有界重试的 seqlock，不等待写者。
pub fn read_desired(ptr: *const SharedBlock) -> Option<DesiredSnapshot> {
    if ptr.is_null() {
        return None;
    }
    // SAFETY: ptr 指向宿主创建且存活的 128 字节共享块。
    let b = unsafe { &*ptr };
    if b.magic.load(Ordering::Acquire) != AL_APO_SHM_MAGIC
        || b.layout_version.load(Ordering::Acquire) != AL_APO_SHM_LAYOUT_VERSION
    {
        return None;
    }
    for _ in 0..4 {
        let s1 = b.desired_seq.load(Ordering::Acquire);
        if s1 & 1 != 0 {
            // 写者正在更新：本块不读取旧半成品。
            continue;
        }
        let session = b.session.load(Ordering::Relaxed);
        let version = b.desired_version.load(Ordering::Relaxed);
        let mode = b.desired_mode.load(Ordering::Relaxed);
        let gain_millidb = b.desired_gain_millidb.load(Ordering::Relaxed);
        let lease_ms = b.lease_ms.load(Ordering::Relaxed);
        let flags = b.desired_flags.load(Ordering::Relaxed);
        let s2 = b.desired_seq.load(Ordering::Acquire);
        if s1 == s2 {
            return Some(DesiredSnapshot {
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

/// 组件实时侧回写实际状态：CAS 尝试占用 actual_seq，失败（其它实例正在写）则本块跳过。
pub fn write_actual(ptr: *mut SharedBlock, actual: &ActualSnapshot, now_qpc: i64) {
    if ptr.is_null() {
        return;
    }
    // SAFETY: 同 read_desired；只在映射有效期内调用。
    let b = unsafe { &*ptr };
    let seq = b.actual_seq.load(Ordering::Relaxed);
    if seq & 1 != 0 {
        return;
    }
    if b.actual_seq
        .compare_exchange(seq, seq + 1, Ordering::Acquire, Ordering::Relaxed)
        .is_err()
    {
        return;
    }
    b.ack_desired_seq
        .store(actual.ack_desired_seq, Ordering::Relaxed);
    b.actual_version.store(actual.version, Ordering::Relaxed);
    b.actual_mode.store(actual.mode, Ordering::Relaxed);
    b.actual_flags.store(actual.flags, Ordering::Relaxed);
    b.actual_frame.store(actual.frame, Ordering::Relaxed);
    b.actual_processed
        .store(actual.processed, Ordering::Relaxed);
    b.actual_generation
        .store(actual.generation, Ordering::Relaxed);
    b.actual_lock_generation
        .store(actual.lock_generation, Ordering::Relaxed);
    b.actual_deadline_qpc
        .store(actual.deadline_qpc, Ordering::Relaxed);
    b.component_pid.store(actual.pid, Ordering::Relaxed);
    b.sample_rate.store(actual.sample_rate, Ordering::Relaxed);
    b.channels.store(actual.channels, Ordering::Relaxed);
    b.actual_qpc.store(now_qpc, Ordering::Relaxed);
    b.actual_seq.store(seq + 2, Ordering::Release);
}

/// 宿主侧读取组件回写：有界重试 seqlock。
#[allow(dead_code)]
pub fn host_read_actual(ptr: *const SharedBlock) -> Option<ActualSnapshot> {
    if ptr.is_null() {
        return None;
    }
    // SAFETY: 同 read_desired。
    let b = unsafe { &*ptr };
    for _ in 0..16 {
        let s1 = b.actual_seq.load(Ordering::Acquire);
        if s1 & 1 != 0 {
            std::hint::spin_loop();
            continue;
        }
        let a = ActualSnapshot {
            ack_desired_seq: b.ack_desired_seq.load(Ordering::Relaxed),
            version: b.actual_version.load(Ordering::Relaxed),
            mode: b.actual_mode.load(Ordering::Relaxed),
            flags: b.actual_flags.load(Ordering::Relaxed),
            frame: b.actual_frame.load(Ordering::Relaxed),
            processed: b.actual_processed.load(Ordering::Relaxed),
            generation: b.actual_generation.load(Ordering::Relaxed),
            lock_generation: b.actual_lock_generation.load(Ordering::Relaxed),
            deadline_qpc: b.actual_deadline_qpc.load(Ordering::Relaxed),
            pid: b.component_pid.load(Ordering::Relaxed),
            sample_rate: b.sample_rate.load(Ordering::Relaxed),
            channels: b.channels.load(Ordering::Relaxed),
        };
        let s2 = b.actual_seq.load(Ordering::Acquire);
        if s1 == s2 {
            return Some(a);
        }
    }
    None
}

/// QPC 频率（进程内缓存）。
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

/// 当前 QPC 计数值。
#[inline]
pub fn qpc_now() -> i64 {
    let mut c = 0i64;
    unsafe {
        let _ = QueryPerformanceCounter(&mut c);
    }
    c
}

/// 毫秒转 QPC tick。
#[inline]
pub fn ms_to_ticks(ms: u32) -> i64 {
    (i128::from(ms) * i128::from(qpc_frequency()) / 1000) as i64
}

// ---------------------------------------------------------------------------
// 共享内存挂接
// ---------------------------------------------------------------------------

struct SharedMapping {
    handle: HANDLE,
    view: MEMORY_MAPPED_VIEW_ADDRESS,
}
// SAFETY: HANDLE 与映射视图由本结构独占管理，跨线程只传递所有权。
unsafe impl Send for SharedMapping {}

/// 组件对命名共享内存的挂接。非实时阶段挂接；实时侧只做原子读写。
pub struct SharedAttachment {
    ptr: std::sync::atomic::AtomicPtr<SharedBlock>,
    mapping: Mutex<Option<SharedMapping>>,
}

// SAFETY: AtomicPtr 只在挂接/析构（非实时）与实时读取之间按 Acquire/Release 发布。
unsafe impl Sync for SharedAttachment {}

impl SharedAttachment {
    pub fn new() -> Self {
        Self {
            ptr: std::sync::atomic::AtomicPtr::new(std::ptr::null_mut()),
            mapping: Mutex::new(None),
        }
    }

    /// 非实时阶段尝试打开宿主创建的命名共享块。失败保持未挂接（直通）。
    pub fn try_attach(&self) {
        if !self.ptr.load(Ordering::Acquire).is_null() {
            return;
        }
        let mut guard = self.mapping.lock().unwrap_or_else(|e| e.into_inner());
        if guard.is_some() {
            return;
        }
        let name = std::env::var_os(AL_APO_SHM_ENV)
            .and_then(|v| v.to_str().map(str::to_owned))
            .filter(|v| !v.is_empty())
            .unwrap_or_else(|| AL_APO_SHM_NAME.to_owned());
        let wide: Vec<u16> = name.encode_utf16().chain(std::iter::once(0)).collect();
        unsafe {
            let handle = match OpenFileMappingW(
                FILE_MAP_READ.0 | FILE_MAP_WRITE.0,
                false,
                PCWSTR(wide.as_ptr()),
            ) {
                Ok(h) => h,
                Err(_) => return,
            };
            let view = MapViewOfFile(handle, FILE_MAP_READ | FILE_MAP_WRITE, 0, 0, 0);
            if view.Value.is_null() {
                let _ = CloseHandle(handle);
                return;
            }
            let ptr = view.Value as *mut SharedBlock;
            let b = &*ptr;
            if b.magic.load(Ordering::Acquire) != AL_APO_SHM_MAGIC
                || b.layout_version.load(Ordering::Acquire) != AL_APO_SHM_LAYOUT_VERSION
            {
                let _ = UnmapViewOfFile(view);
                let _ = CloseHandle(handle);
                return;
            }
            // 非实时阶段触碰整块，避免实时回调首次访问触发缺页。
            let _ = b.actual_seq.load(Ordering::Relaxed);
            *guard = Some(SharedMapping { handle, view });
            self.ptr.store(ptr, Ordering::Release);
        }
    }

    /// 当前挂接的共享块指针（未挂接为空）。
    #[inline]
    pub fn raw(&self) -> *mut SharedBlock {
        self.ptr.load(Ordering::Acquire)
    }

    #[allow(dead_code)]
    pub fn is_attached(&self) -> bool {
        !self.raw().is_null()
    }

    /// 单测：把调用方持有的共享块地址直接挂接到实例，绕过命名映射。
    #[cfg(test)]
    pub(crate) fn attach_for_test(&self, ptr: *mut SharedBlock) {
        self.ptr.store(ptr, Ordering::Release);
    }

    #[cfg(test)]
    pub(crate) fn detach_for_test(&self) {
        self.ptr.store(std::ptr::null_mut(), Ordering::Release);
    }
}

impl Drop for SharedAttachment {
    fn drop(&mut self) {
        self.ptr.store(std::ptr::null_mut(), Ordering::Release);
        let mut guard = self.mapping.lock().unwrap_or_else(|e| e.into_inner());
        if let Some(m) = guard.take() {
            unsafe {
                let _ = UnmapViewOfFile(m.view);
                let _ = CloseHandle(m.handle);
            }
        }
    }
}
