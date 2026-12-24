//! 实时回调与块边界控制提交（无堆分配、无锁、无 IO、无日志）。
use crate::apo::ApoInner;
use crate::control::{
    ms_to_ticks, qpc_now, read_desired, write_actual, ActualSnapshot,
    AL_APO_CTRL_FLAG_CLEAR_EMERGENCY_MUTE, AL_APO_CTRL_FLAG_KNOWN_MASK,
};
use crate::ids::*;
use audiolens_live::apo::{ApoKernel, MODE_MUTE, MODE_PASSTHROUGH};
use audiolens_live::CAP;
use std::ptr;
use std::sync::atomic::Ordering;
use windows::Win32::Media::Audio::Apo::{
    APO_BUFFER_FLAGS, APO_CONNECTION_PROPERTY, BUFFER_INVALID, BUFFER_SILENT, BUFFER_VALID,
};

/// 控制候选（同一块内按版本升序提交）。
#[derive(Clone, Copy)]
struct Candidate {
    version: u32,
    mode: u32,
    gain_db: f32,
    lease_ms: u32,
    local: bool,
    /// 共享控制中显式的解除紧急静音标志（同进程非静音控制总是可解除）。
    clear_mute: bool,
    desired_seq: u32,
}

/// 实时侧全部可变状态。只在 APOProcess / 配置接口中独占访问。
pub(crate) struct RtState {
    pub(crate) kernel: ApoKernel,
    pub(crate) rate: u32,
    pub(crate) channels: u32,
    // 控制提交状态
    local_seen: u32,
    shared_seen_seq: u32,
    shared_session: u64,
    applied_version: u32,
    actual_mode: u32,
    gain_db: f32,
    deadline_qpc: i64,
    emergency_latched: bool,
    ack_desired_seq: u32,
    receipt_valid: bool,
    receipt_frame: u64,
    faulted: bool,
    /// 跨锁定单调递增的已处理帧总数（不回绕到 0）。
    total_frames: u64,
    /// 当前锁定代次，每次成功 LockForProcess 递增。
    pub(crate) lock_generation: u32,
    /// 预分配的交错处理缓冲（[f32; CAP*2]），隔离输入输出别名与重叠。
    scratch: Box<[f32]>,
}

impl RtState {
    pub(crate) fn new() -> Self {
        Self {
            kernel: ApoKernel::new(48_000),
            rate: 48_000,
            channels: 0,
            local_seen: 0,
            shared_seen_seq: 0,
            shared_session: 0,
            applied_version: 0,
            actual_mode: MODE_PASSTHROUGH,
            gain_db: 0.0,
            deadline_qpc: 0,
            emergency_latched: false,
            ack_desired_seq: 0,
            receipt_valid: false,
            receipt_frame: 0,
            faulted: false,
            total_frames: 0,
            lock_generation: 0,
            scratch: vec![0.0f32; CAP * 2].into_boxed_slice(),
        }
    }

    /// 新锁定：锁定内帧计数从 0 开始，恢复既有效果状态（跨锁定保持已接收控制与紧急静音）。
    /// 跨锁定单调计数 total_frames 与锁定代次 lock_generation 由调用方维护，不在锁定时清零。
    /// 缓冲已在构造时预分配，这里只复位状态，不做堆分配。
    pub(crate) fn on_lock(&mut self, inner: &ApoInner) {
        self.scratch.fill(0.0);
        self.kernel = ApoKernel::new(self.rate);
        let mode = if self.emergency_latched {
            MODE_MUTE
        } else {
            self.actual_mode
        };
        self.actual_mode = mode;
        self.kernel.jump(mode, self.gain_db);
        self.receipt_frame = 0;
        if self.applied_version > 0 {
            // 既有控制在新的锁定后从帧 0 仍生效，刷新回执。
            self.receipt_valid = true;
            inner
                .receipt
                .publish(self.applied_version, self.actual_mode, 0);
        } else {
            self.receipt_valid = false;
            inner.receipt.clear();
        }
    }

    /// 解锁：释放本次锁定的处理状态，回执失效（控制版本与紧急静音锁存保留到下次锁定）。
    pub(crate) fn on_unlock(&mut self, inner: &ApoInner) {
        self.kernel = ApoKernel::new(self.rate);
        self.receipt_valid = false;
        self.receipt_frame = 0;
        inner.receipt.clear();
    }

    /// 块边界提交控制：共享内存期望 → 同进程控制 → 租约到期退回直通。
    fn poll_control(&mut self, inner: &ApoInner, now: i64) {
        let mut shared_candidate: Option<Candidate> = None;
        let shm = inner.shared.raw();
        if !shm.is_null() {
            if let Some(snap) = read_desired(shm) {
                if snap.session != 0 && snap.session != self.shared_session {
                    // 新控制会话：旧会话租约作废，回到直通；已锁存的紧急静音保持。
                    self.shared_session = snap.session;
                    self.shared_seen_seq = 0;
                    self.applied_version = 0;
                    inner.applied_version.store(0, Ordering::Release);
                    if !self.emergency_latched {
                        self.actual_mode = MODE_PASSTHROUGH;
                        self.deadline_qpc = 0;
                        self.kernel.apply(MODE_PASSTHROUGH, self.gain_db);
                    }
                }
                if snap.seq != self.shared_seen_seq {
                    self.shared_seen_seq = snap.seq;
                    let gain_db = snap.gain_millidb as f32 / 1000.0;
                    let valid = snap.flags & !AL_APO_CTRL_FLAG_KNOWN_MASK == 0
                        && snap.version > 0
                        && snap.mode <= MODE_MUTE
                        && gain_db.is_finite()
                        && (GAIN_MIN_DB..=GAIN_MAX_DB).contains(&gain_db)
                        && (LEASE_MIN_MS..=LEASE_MAX_MS).contains(&snap.lease_ms);
                    if valid {
                        if snap.version > self.applied_version {
                            shared_candidate = Some(Candidate {
                                version: snap.version,
                                mode: snap.mode,
                                gain_db,
                                lease_ms: snap.lease_ms,
                                local: false,
                                clear_mute: snap.flags & AL_APO_CTRL_FLAG_CLEAR_EMERGENCY_MUTE != 0,
                                desired_seq: snap.seq,
                            });
                        }
                    } else {
                        self.faulted = true;
                    }
                }
            }
        }

        let mut local_candidate: Option<Candidate> = None;
        if let Some(cmd) = inner.local.read() {
            if cmd.version > self.local_seen {
                self.local_seen = cmd.version;
                if cmd.version > self.applied_version {
                    local_candidate = Some(Candidate {
                        version: cmd.version,
                        mode: cmd.mode,
                        gain_db: cmd.gain_db,
                        lease_ms: cmd.lease_ms,
                        local: true,
                        clear_mute: false,
                        desired_seq: 0,
                    });
                }
            }
        }

        match (local_candidate, shared_candidate) {
            (Some(l), Some(s)) => {
                if l.version <= s.version {
                    self.apply_candidate(inner, l, now);
                    self.apply_candidate(inner, s, now);
                } else {
                    self.apply_candidate(inner, s, now);
                    self.apply_candidate(inner, l, now);
                }
            }
            (Some(l), None) => self.apply_candidate(inner, l, now),
            (None, Some(s)) => self.apply_candidate(inner, s, now),
            _ => {}
        }

        // 租约到期：普通增强在下一块立即退回原声；紧急静音不因租约到期解除。
        if self.actual_mode == MODE_PEAK_EQ && self.deadline_qpc != 0 && now >= self.deadline_qpc {
            self.deadline_qpc = 0;
            self.actual_mode = MODE_PASSTHROUGH;
            self.kernel.apply(MODE_PASSTHROUGH, self.gain_db);
            if self.receipt_valid {
                let frame = self.kernel.frames();
                self.receipt_frame = frame;
                inner
                    .receipt
                    .publish(self.applied_version, MODE_PASSTHROUGH, frame);
            }
        }
    }

    fn apply_candidate(&mut self, inner: &ApoInner, c: Candidate, now: i64) {
        if c.version == 0 || c.version <= self.applied_version {
            return;
        }
        let is_mute = c.mode == MODE_MUTE;
        // 解除路径：同进程控制发送非静音模式，或共享控制显式携带
        // AL_APO_CTRL_FLAG_CLEAR_EMERGENCY_MUTE 标志发送非静音模式。
        let may_clear = !is_mute && (c.local || c.clear_mute);
        let effective = if is_mute {
            self.emergency_latched = true;
            MODE_MUTE
        } else if self.emergency_latched && !may_clear {
            // 紧急静音优先：普通共享控制/遥控/预设无法解除。
            MODE_MUTE
        } else {
            if may_clear {
                self.emergency_latched = false;
            }
            c.mode
        };
        self.applied_version = c.version;
        inner.applied_version.store(c.version, Ordering::Release);
        self.actual_mode = effective;
        if effective == MODE_MUTE {
            self.deadline_qpc = 0;
            self.kernel.apply(MODE_MUTE, c.gain_db);
        } else {
            self.gain_db = c.gain_db;
            // 只有会改变波形的增强模式需要租约；直通无需到期处理。
            self.deadline_qpc = if effective == MODE_PEAK_EQ && c.lease_ms > 0 {
                now.saturating_add(ms_to_ticks(c.lease_ms))
            } else {
                0
            };
            self.kernel.apply(effective, c.gain_db);
        }
        if !c.local {
            self.ack_desired_seq = c.desired_seq;
        }
        let frame = self.kernel.frames();
        self.receipt_frame = frame;
        self.receipt_valid = true;
        inner.receipt.publish(c.version, effective, frame);
    }

    fn publish_actual(&self, inner: &ApoInner, now: i64) {
        let ptr = inner.shared.raw();
        if ptr.is_null() {
            return;
        }
        let mut flags = ACTUAL_FLAG_SHARED_ATTACHED;
        if self.deadline_qpc > now {
            flags |= ACTUAL_FLAG_LEASE_ACTIVE;
        }
        if self.emergency_latched {
            flags |= ACTUAL_FLAG_EMERGENCY_LATCHED;
        }
        if self.faulted {
            flags |= ACTUAL_FLAG_FAULT;
        }
        let actual = ActualSnapshot {
            ack_desired_seq: self.ack_desired_seq,
            version: self.applied_version,
            mode: self.actual_mode,
            flags,
            // frame 相对当前锁定代次；processed 跨锁定单调递增。
            frame: self.receipt_frame,
            processed: self.total_frames,
            generation: inner.generation,
            lock_generation: self.lock_generation,
            deadline_qpc: self.deadline_qpc,
            pid: inner.pid,
            sample_rate: self.rate,
            channels: self.channels,
        };
        write_actual(ptr, &actual, now);
    }
}

impl ApoInner {
    /// 实时回调主体。所有路径均有界，不做分配/加锁/IO/日志。
    ///
    /// # Safety
    /// 调用方保证连接属性指针及缓冲由音频引擎按 APO 约定提供。
    pub(crate) unsafe fn process_rt(
        &self,
        num_in: u32,
        pp_in: *const *const APO_CONNECTION_PROPERTY,
        num_out: u32,
        pp_out: *mut *mut APO_CONNECTION_PROPERTY,
    ) {
        if num_in == 0 || num_out == 0 || pp_in.is_null() || pp_out.is_null() {
            return;
        }
        let rt = &mut *self.rt.get();
        let in_ptr = *pp_in;
        let out_ptr = *pp_out;
        if in_ptr.is_null() || out_ptr.is_null() {
            return;
        }
        let in_prop: APO_CONNECTION_PROPERTY = *in_ptr;
        let out_prop: &mut APO_CONNECTION_PROPERTY = &mut *out_ptr;
        let frames = in_prop.u32ValidFrameCount as usize;
        let ch = rt.channels as usize;

        // 未锁定或格式无效时不处理音频：只输出静音，避免越界访问或提前提交控制。
        if !self.locked.load(Ordering::Acquire) || (ch != 1 && ch != 2) {
            if frames > 0 && (ch == 1 || ch == 2) && out_prop.pBuffer != 0 {
                let dst = out_prop.pBuffer as *mut f32;
                for i in 0..frames * ch {
                    *dst.add(i) = 0.0;
                }
            }
            out_prop.u32ValidFrameCount = if ch == 1 || ch == 2 { frames as u32 } else { 0 };
            out_prop.u32BufferFlags = BUFFER_SILENT;
            return;
        }

        let now = qpc_now();
        rt.poll_control(self, now);

        let in_buf = in_prop.pBuffer as *const f32;
        let out_buf = out_prop.pBuffer as *mut f32;
        let in_flags: APO_BUFFER_FLAGS = in_prop.u32BufferFlags;
        let in_silent =
            in_flags.0 == BUFFER_SILENT.0 || in_flags.0 == BUFFER_INVALID.0 || in_buf.is_null();
        let out_ok = !out_buf.is_null();
        let scratch = rt.scratch.as_mut_ptr();

        if frames > 0 {
            let mut done = 0usize;
            while done < frames {
                let chunk = (frames - done).min(CAP);
                let count = chunk * ch;
                if in_silent {
                    // 输入静音/无效：预分配缓冲清零
                    for i in 0..count {
                        *scratch.add(i) = 0.0;
                    }
                } else {
                    ptr::copy_nonoverlapping(in_buf.add(done * ch), scratch, count);
                }
                if ch == 1 {
                    for i in 0..chunk {
                        let x = *scratch.add(i);
                        let y = rt.kernel.step([x, 0.0]);
                        *scratch.add(i) = y[0];
                    }
                } else {
                    for i in 0..chunk {
                        let l = *scratch.add(i * 2);
                        let r = *scratch.add(i * 2 + 1);
                        let y = rt.kernel.step([l, r]);
                        *scratch.add(i * 2) = y[0];
                        *scratch.add(i * 2 + 1) = y[1];
                    }
                }
                if out_ok {
                    ptr::copy_nonoverlapping(scratch, out_buf.add(done * ch), count);
                }
                done += chunk;
            }
        }
        if frames > 0 {
            // 跨锁定单调的已处理帧数；与锁内 kernel.frames() 相互独立。
            rt.total_frames = rt.total_frames.saturating_add(frames as u64);
        }
        if out_ok {
            out_prop.u32ValidFrameCount = frames as u32;
            out_prop.u32BufferFlags = BUFFER_VALID;
            // 输出非有限值隔离双保险（内核已处理，这里防御性再检查）。
            if frames > 0 {
                for i in 0..frames * ch {
                    let p = out_buf.add(i);
                    let v = *p;
                    if !v.is_finite() {
                        *p = 0.0;
                    }
                }
            }
        } else {
            out_prop.u32ValidFrameCount = 0;
            out_prop.u32BufferFlags = BUFFER_SILENT;
        }

        // 额外输出连接（通常不存在）：隔离保护地复制输入。
        if num_out > 1 && frames > 0 {
            for k in 1..num_out as usize {
                let p = *pp_out.add(k);
                if p.is_null() {
                    continue;
                }
                let prop = &mut *p;
                let dst = prop.pBuffer as *mut f32;
                if !dst.is_null() {
                    for i in 0..frames * ch {
                        let mut v = if in_silent || in_buf.is_null() {
                            0.0
                        } else {
                            *in_buf.add(i)
                        };
                        if !v.is_finite() {
                            v = 0.0;
                        }
                        *dst.add(i) = v;
                    }
                }
                prop.u32ValidFrameCount = frames as u32;
                prop.u32BufferFlags = BUFFER_VALID;
            }
        }

        rt.publish_actual(self, now);
    }
}
