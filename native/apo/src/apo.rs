//! AudioLens APO COM 对象：IAudioProcessingObject / IAudioProcessingObjectConfiguration /
//! IAudioProcessingObjectRT / IAudioSystemEffects2（MFX 系统效果语义）。
use crate::control::{LocalControl, ReceiptSlot, SharedAttachment};
use crate::ids::*;
use crate::rt::RtState;
use audiolens_live::apo::{ApoKernel, MODE_MUTE, MODE_PASSTHROUGH, MODE_PEAK_EQ};
use std::cell::UnsafeCell;
use std::ffi::c_void;
use std::ptr;
use std::sync::atomic::{AtomicBool, AtomicU32, AtomicUsize, Ordering};
use std::sync::Arc;
use windows::core::{implement, Interface, Result, GUID};
use windows::Win32::Foundation::HANDLE;
use windows::Win32::Media::Audio::Apo::{
    IAudioMediaType, IAudioProcessingObject, IAudioProcessingObjectConfiguration,
    IAudioProcessingObjectConfiguration_Impl, IAudioProcessingObjectRT,
    IAudioProcessingObjectRT_Impl, IAudioProcessingObject_Impl, IAudioSystemEffects2,
    IAudioSystemEffects2_Impl, IAudioSystemEffects_Impl, APOERR_ALREADY_INITIALIZED,
    APOERR_ALREADY_UNLOCKED, APOERR_APO_LOCKED, APOERR_FORMAT_NOT_SUPPORTED,
    APOERR_INVALID_APO_CLSID, APOERR_INVALID_CONNECTION_FORMAT,
    APOERR_INVALID_OUTPUT_MAXFRAMECOUNT, APOERR_NOT_INITIALIZED, APOERR_NUM_CONNECTIONS_INVALID,
    APO_CONNECTION_DESCRIPTOR, APO_CONNECTION_PROPERTY, APO_FLAG_DEFAULT, APO_REG_PROPERTIES,
};
use windows::Win32::System::Com::CoTaskMemAlloc;

/// 进程内 APO 实例状态。控制面字段用原子/seqlock 与实时面交互。
pub(crate) struct ApoInner {
    pub(crate) key: AtomicUsize,
    pub(crate) generation: u64,
    pub(crate) pid: u32,
    pub(crate) initialized: AtomicBool,
    pub(crate) locked: AtomicBool,
    pub(crate) rate: AtomicU32,
    pub(crate) channels: AtomicU32,
    /// 锁定阶段记录的输入/输出格式与每个连接的最大帧数。
    pub(crate) input_rate: AtomicU32,
    pub(crate) input_channels: AtomicU32,
    pub(crate) output_rate: AtomicU32,
    pub(crate) output_channels: AtomicU32,
    pub(crate) input_max_frames: AtomicU32,
    pub(crate) output_max_frames: AtomicU32,
    pub(crate) local: LocalControl,
    pub(crate) receipt: ReceiptSlot,
    pub(crate) shared: SharedAttachment,
    /// 最近一次被组件接收的版本（控制端用于保证版本严格递增）。
    pub(crate) applied_version: AtomicU32,
    /// 锁定代次计数器（每次成功 LockForProcess 递增）。
    pub(crate) lock_epoch: AtomicU32,
    /// 实时状态只在 APOProcess/配置接口访问；由音频引擎保证不并发。
    pub(crate) rt: UnsafeCell<RtState>,
}

// SAFETY: 实时状态由引擎串行化（APOProcess 与 LockForProcess/UnlockForProcess/Reset 不并发），
// 其余字段全部为原子量或内部带锁的控制结构。
unsafe impl Sync for ApoInner {}

impl ApoInner {
    pub(crate) fn new() -> Self {
        static INSTANCE_SEQ: AtomicU32 = AtomicU32::new(0);
        let seq = INSTANCE_SEQ.fetch_add(1, Ordering::Relaxed).wrapping_add(1);
        // SAFETY: GetCurrentProcessId 无参数且总是成功。
        let pid = unsafe { windows::Win32::System::Threading::GetCurrentProcessId() };
        let generation = (u64::from(pid) << 32) | u64::from(seq);
        Self {
            key: AtomicUsize::new(0),
            generation,
            pid,
            initialized: AtomicBool::new(false),
            locked: AtomicBool::new(false),
            rate: AtomicU32::new(0),
            channels: AtomicU32::new(0),
            input_rate: AtomicU32::new(0),
            input_channels: AtomicU32::new(0),
            output_rate: AtomicU32::new(0),
            output_channels: AtomicU32::new(0),
            input_max_frames: AtomicU32::new(0),
            output_max_frames: AtomicU32::new(0),
            local: LocalControl::new(),
            receipt: ReceiptSlot::new(),
            shared: SharedAttachment::new(),
            applied_version: AtomicU32::new(0),
            lock_epoch: AtomicU32::new(0),
            rt: UnsafeCell::new(RtState::new()),
        }
    }
}

/// 创建并登记一个 APO COM 对象（同进程控制 API 通过接口指针反查此实例）。
pub(crate) fn create_object() -> IAudioProcessingObject {
    let inner = Arc::new(ApoInner::new());
    let obj = AudioLensApo {
        inner: Arc::clone(&inner),
    };
    let iface: IAudioProcessingObject = obj.into();
    let key = iface.as_raw() as usize;
    inner.key.store(key, Ordering::Release);
    crate::register_object(key, &inner);
    crate::LIVE_OBJECTS.fetch_add(1, Ordering::AcqRel);
    iface
}

#[implement(
    IAudioProcessingObject,
    IAudioProcessingObjectConfiguration,
    IAudioProcessingObjectRT,
    IAudioSystemEffects2
)]
pub struct AudioLensApo {
    pub(crate) inner: Arc<ApoInner>,
}

impl Drop for AudioLensApo {
    fn drop(&mut self) {
        let key = self.inner.key.load(Ordering::Acquire);
        if key != 0 {
            crate::unregister_object(key);
        }
        crate::LIVE_OBJECTS.fetch_sub(1, Ordering::AcqRel);
    }
}

fn descriptor_format(desc: &APO_CONNECTION_DESCRIPTOR) -> Option<&IAudioMediaType> {
    // ManuallyDrop<Option<IAudioMediaType>> 与 Option<IAudioMediaType> 内存布局一致。
    let opt: &Option<IAudioMediaType> = unsafe {
        &*(&desc.pFormat as *const std::mem::ManuallyDrop<Option<IAudioMediaType>>
            as *const Option<IAudioMediaType>)
    };
    opt.as_ref()
}

fn fill_utf16(dst: &mut [u16; 256], text: &str) {
    let mut i = 0usize;
    for unit in text.encode_utf16() {
        if i >= dst.len() - 1 {
            break;
        }
        dst[i] = unit;
        i += 1;
    }
    if i < dst.len() {
        dst[i] = 0;
    }
}

impl IAudioProcessingObject_Impl for AudioLensApo_Impl {
    fn Reset(&self) -> Result<()> {
        ffi_guard(Err(E_FAIL.into()), || {
            // SAFETY: 引擎保证 Reset 与 APOProcess 不并发。
            let rt = unsafe { &mut *self.inner.rt.get() };
            rt.kernel.reset();
            Ok(())
        })
    }

    fn GetLatency(&self) -> Result<i64> {
        // 零延迟：峰值 EQ 为 IIR、限幅为零延迟瞬时收紧，不引入采样延迟。
        Ok(0)
    }

    fn GetRegistrationProperties(&self) -> Result<*mut APO_REG_PROPERTIES> {
        ffi_guard(Err(E_FAIL.into()), || {
            // 柔性数组：末尾附加 3 个额外接口 IID。
            let extra = 3usize;
            let bytes =
                std::mem::size_of::<APO_REG_PROPERTIES>() + extra * std::mem::size_of::<GUID>();
            // SAFETY: CoTaskMemAlloc 由调用方（音频引擎）用 CoTaskMemFree 释放。
            let raw = unsafe { CoTaskMemAlloc(bytes) } as *mut APO_REG_PROPERTIES;
            if raw.is_null() {
                return Err(E_OUTOFMEMORY.into());
            }
            let mut props = APO_REG_PROPERTIES {
                clsid: CLSID_AUDIOLENS,
                Flags: APO_FLAG_DEFAULT,
                u32MajorVersion: 1,
                u32MinorVersion: 0,
                u32MinInputConnections: 1,
                u32MaxInputConnections: 1,
                u32MinOutputConnections: 1,
                u32MaxOutputConnections: 1,
                u32MaxInstances: u32::MAX,
                u32NumAPOInterfaces: 4,
                iidAPOInterfaceList: [IAudioProcessingObject::IID],
                ..Default::default()
            };
            // APO_EFFECT/MFX 语义：效果型系统组件，要求采样率/位深/声道数匹配，
            // 1 入 1 出；接口列表声明系统效果（MFX）与 RT 处理接口。
            fill_utf16(&mut props.szFriendlyName, "AudioLens APO (MFX)");
            fill_utf16(&mut props.szCopyrightInfo, "AudioLens");
            let iids = [
                IAudioProcessingObjectConfiguration::IID,
                IAudioProcessingObjectRT::IID,
                IAudioSystemEffects2::IID,
            ];
            // SAFETY: 已按 size_of + 3*size_of::<GUID> 分配，紧随其后的空间用于额外 IID。
            unsafe {
                raw.write(props);
                let tail =
                    (raw as *mut u8).add(std::mem::size_of::<APO_REG_PROPERTIES>()) as *mut GUID;
                for (i, iid) in iids.iter().enumerate() {
                    tail.add(i).write(*iid);
                }
            }
            Ok(raw)
        })
    }

    fn Initialize(&self, cbdatasize: u32, pbydata: *const u8) -> Result<()> {
        ffi_guard(Err(E_FAIL.into()), || {
            let inner = &self.inner;
            if inner.initialized.load(Ordering::Acquire) {
                return Err(APOERR_ALREADY_INITIALIZED.into());
            }
            if pbydata.is_null() || cbdatasize < 20 {
                return Err(E_INVALIDARG.into());
            }
            // APOInitBaseStruct { cbSize: u32, clsid: GUID }
            let cb = unsafe { ptr::read_unaligned(pbydata as *const u32) };
            if cb < 20 || cb > cbdatasize {
                return Err(E_INVALIDARG.into());
            }
            let clsid = unsafe { ptr::read_unaligned(pbydata.add(4) as *const GUID) };
            if clsid != CLSID_AUDIOLENS {
                return Err(APOERR_INVALID_APO_CLSID.into());
            }
            // 非实时阶段挂接跨进程控制共享块；宿主尚未创建时保持直通。
            inner.shared.try_attach();
            if inner
                .initialized
                .compare_exchange(false, true, Ordering::AcqRel, Ordering::Acquire)
                .is_err()
            {
                return Err(APOERR_ALREADY_INITIALIZED.into());
            }
            Ok(())
        })
    }

    fn IsInputFormatSupported(
        &self,
        poppositeformat: Option<&IAudioMediaType>,
        prequestedinputformat: Option<&IAudioMediaType>,
    ) -> Result<IAudioMediaType> {
        ffi_guard(Err(APOERR_FORMAT_NOT_SUPPORTED.into()), || {
            let info = crate::format::validate_request(prequestedinputformat, poppositeformat)?;
            Ok(crate::format::make_media_type(info))
        })
    }

    fn IsOutputFormatSupported(
        &self,
        poppositeformat: Option<&IAudioMediaType>,
        prequestedoutputformat: Option<&IAudioMediaType>,
    ) -> Result<IAudioMediaType> {
        ffi_guard(Err(APOERR_FORMAT_NOT_SUPPORTED.into()), || {
            let info = crate::format::validate_request(prequestedoutputformat, poppositeformat)?;
            Ok(crate::format::make_media_type(info))
        })
    }

    fn GetInputChannelCount(&self) -> Result<u32> {
        ffi_guard(Err(E_FAIL.into()), || {
            let ch = self.inner.channels.load(Ordering::Acquire);
            Ok(if ch == 0 { 2 } else { ch })
        })
    }
}

impl IAudioProcessingObjectConfiguration_Impl for AudioLensApo_Impl {
    fn LockForProcess(
        &self,
        u32numinputconnections: u32,
        ppinputconnections: *const *const APO_CONNECTION_DESCRIPTOR,
        u32numoutputconnections: u32,
        ppoutputconnections: *const *const APO_CONNECTION_DESCRIPTOR,
    ) -> Result<()> {
        ffi_guard(Err(E_FAIL.into()), || {
            let inner = &self.inner;
            if !inner.initialized.load(Ordering::Acquire) {
                return Err(APOERR_NOT_INITIALIZED.into());
            }
            if inner.locked.load(Ordering::Acquire) {
                return Err(APOERR_APO_LOCKED.into());
            }
            if u32numinputconnections != 1 || u32numoutputconnections != 1 {
                return Err(APOERR_NUM_CONNECTIONS_INVALID.into());
            }
            if ppinputconnections.is_null() || ppoutputconnections.is_null() {
                return Err(E_POINTER.into());
            }
            let in_desc_ptr = unsafe { *ppinputconnections };
            let out_desc_ptr = unsafe { *ppoutputconnections };
            if in_desc_ptr.is_null() || out_desc_ptr.is_null() {
                return Err(E_POINTER.into());
            }
            let in_desc = unsafe { &*in_desc_ptr };
            let out_desc = unsafe { &*out_desc_ptr };
            if in_desc.u32MaxFrameCount == 0 || out_desc.u32MaxFrameCount == 0 {
                return Err(APOERR_INVALID_OUTPUT_MAXFRAMECOUNT.into());
            }
            let in_fmt = descriptor_format(in_desc).ok_or(APOERR_FORMAT_NOT_SUPPORTED)?;
            let out_fmt = descriptor_format(out_desc).ok_or(APOERR_FORMAT_NOT_SUPPORTED)?;
            let in_info =
                crate::format::parse_media_type(in_fmt).ok_or(APOERR_FORMAT_NOT_SUPPORTED)?;
            let out_info =
                crate::format::parse_media_type(out_fmt).ok_or(APOERR_FORMAT_NOT_SUPPORTED)?;
            if in_info != out_info {
                return Err(APOERR_INVALID_CONNECTION_FORMAT.into());
            }
            if inner
                .locked
                .compare_exchange(false, true, Ordering::AcqRel, Ordering::Acquire)
                .is_err()
            {
                return Err(APOERR_APO_LOCKED.into());
            }
            // 非实时阶段再次尝试挂接共享块（宿主可能晚于初始化创建映射）。
            inner.shared.try_attach();
            // SAFETY: 引擎保证 LockForProcess 与 APOProcess/UnlockForProcess 不并发。
            let rt = unsafe { &mut *inner.rt.get() };
            rt.rate = in_info.rate;
            rt.channels = u32::from(in_info.channels);
            // 锁定代次从 1 开始严格递增；0 表示从未成功锁定。
            let next_epoch = inner
                .lock_epoch
                .fetch_add(1, Ordering::AcqRel)
                .wrapping_add(1);
            let next_epoch = if next_epoch == 0 {
                inner
                    .lock_epoch
                    .fetch_add(1, Ordering::AcqRel)
                    .wrapping_add(1)
            } else {
                next_epoch
            };
            rt.lock_generation = next_epoch;
            rt.on_lock(inner);
            inner.rate.store(in_info.rate, Ordering::Release);
            inner
                .channels
                .store(u32::from(in_info.channels), Ordering::Release);
            inner.input_rate.store(in_info.rate, Ordering::Release);
            inner
                .input_channels
                .store(u32::from(in_info.channels), Ordering::Release);
            inner.output_rate.store(out_info.rate, Ordering::Release);
            inner
                .output_channels
                .store(u32::from(out_info.channels), Ordering::Release);
            inner
                .input_max_frames
                .store(in_desc.u32MaxFrameCount, Ordering::Release);
            inner
                .output_max_frames
                .store(out_desc.u32MaxFrameCount, Ordering::Release);
            Ok(())
        })
    }

    fn UnlockForProcess(&self) -> Result<()> {
        ffi_guard(Err(E_FAIL.into()), || {
            let inner = &self.inner;
            if inner
                .locked
                .compare_exchange(true, false, Ordering::AcqRel, Ordering::Acquire)
                .is_err()
            {
                return Err(APOERR_ALREADY_UNLOCKED.into());
            }
            // SAFETY: 引擎保证 UnlockForProcess 与 APOProcess 不并发。
            let rt = unsafe { &mut *inner.rt.get() };
            rt.on_unlock(inner);
            Ok(())
        })
    }
}

impl IAudioProcessingObjectRT_Impl for AudioLensApo_Impl {
    fn APOProcess(
        &self,
        u32numinputconnections: u32,
        ppinputconnections: *const *const APO_CONNECTION_PROPERTY,
        u32numoutputconnections: u32,
        ppoutputconnections: *mut *mut APO_CONNECTION_PROPERTY,
    ) {
        ffi_guard((), || {
            // SAFETY: 指针由音频引擎保证有效；内部做空指针与越界保护，且不跨 FFI panic。
            unsafe {
                self.inner.process_rt(
                    u32numinputconnections,
                    ppinputconnections,
                    u32numoutputconnections,
                    ppoutputconnections,
                );
            }
        })
    }

    fn CalcInputFrames(&self, u32outputframecount: u32) -> u32 {
        u32outputframecount
    }

    fn CalcOutputFrames(&self, u32inputframecount: u32) -> u32 {
        u32inputframecount
    }
}

impl IAudioSystemEffects_Impl for AudioLensApo_Impl {}

impl IAudioSystemEffects2_Impl for AudioLensApo_Impl {
    fn GetEffectsList(
        &self,
        ppeffectsids: *mut *mut GUID,
        pceffects: *mut u32,
        _event: HANDLE,
    ) -> Result<()> {
        ffi_guard(Err(E_FAIL.into()), || {
            if ppeffectsids.is_null() || pceffects.is_null() {
                return Err(E_POINTER.into());
            }
            // SAFETY: 调用方传入有效输出指针。
            unsafe {
                *ppeffectsids = ptr::null_mut();
                *pceffects = 0;
            }
            let raw = unsafe { CoTaskMemAlloc(std::mem::size_of::<GUID>()) } as *mut GUID;
            if raw.is_null() {
                return Err(E_OUTOFMEMORY.into());
            }
            unsafe {
                raw.write(CLSID_AUDIOLENS);
                *ppeffectsids = raw;
                *pceffects = 1;
            }
            Ok(())
        })
    }
}

/// 供单测/集成测试使用：构造直通内核检查模式常量一致。
#[allow(dead_code)]
pub(crate) fn mode_constants_match() -> bool {
    MODE_PASSTHROUGH == audiolens_live::apo::MODE_PASSTHROUGH
        && MODE_PEAK_EQ == audiolens_live::apo::MODE_PEAK_EQ
        && MODE_MUTE == audiolens_live::apo::MODE_MUTE
        && ApoKernel::new(48_000).mode() == MODE_PASSTHROUGH
}

#[allow(dead_code)]
pub(crate) fn unused_import_guard(_: *const c_void) {}
