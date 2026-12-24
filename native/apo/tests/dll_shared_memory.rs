//! 离线真实命名共享内存测试：宿主创建 Local\AudioLens.ApoControl.* 映射，
//! 通过 sharing 控制块验证共享控制、紧急静音锁存与显式解除、锁定代次与单调帧。
use std::ffi::c_void;
use std::mem::ManuallyDrop;
use std::os::windows::ffi::OsStrExt;
use std::ptr;
use windows::core::{implement, Interface, Result, GUID, HRESULT, PCSTR, PCWSTR};
use windows::Win32::Foundation::{
    CloseHandle, FreeLibrary, BOOL, FARPROC, HANDLE, HMODULE, INVALID_HANDLE_VALUE,
};
use windows::Win32::Media::Audio::Apo::*;
use windows::Win32::Media::Audio::WAVEFORMATEX;
use windows::Win32::System::Com::IClassFactory;
use windows::Win32::System::LibraryLoader::{GetProcAddress, LoadLibraryW};
use windows::Win32::System::Memory::{
    CreateFileMappingW, MapViewOfFile, UnmapViewOfFile, FILE_MAP_READ, FILE_MAP_WRITE,
    PAGE_READWRITE,
};

const CLSID_AUDIOLENS: GUID = GUID::from_u128(0xA75DDA11_5248_42DC_91CD_0D22BF70B131);
const S_OK: HRESULT = HRESULT(0);
const MAGIC: u32 = 0x414C_4150;
const LAYOUT_VERSION: u32 = 2;
const FLAG_CLEAR_MUTE: u32 = 1;

const OFF_SESSION: usize = 8;
const OFF_DESIRED_SEQ: usize = 16;
const OFF_DESIRED_VERSION: usize = 20;
const OFF_DESIRED_MODE: usize = 24;
const OFF_DESIRED_GAIN: usize = 28;
const OFF_LEASE_MS: usize = 32;
const OFF_DESIRED_FLAGS: usize = 36;
const OFF_ACK_SEQ: usize = 52;
const OFF_ACTUAL_VERSION: usize = 56;
const OFF_ACTUAL_MODE: usize = 60;
const OFF_ACTUAL_FRAME: usize = 64;
const OFF_ACTUAL_PROCESSED: usize = 72;
const OFF_ACTUAL_FLAGS: usize = 104;
const OFF_ACTUAL_LOCK_GEN: usize = 120;
const FLAG_LEASE_ACTIVE: u32 = 1;
const FLAG_EMERGENCY_LATCHED: u32 = 2;
const FLAG_SHARED_ATTACHED: u32 = 4;

type DllGetClassObjectFn =
    unsafe extern "system" fn(*const GUID, *const GUID, *mut *mut c_void) -> HRESULT;

unsafe fn resolve<T: Copy>(module: HMODULE, name: &str) -> T {
    let c = std::ffi::CString::new(name).unwrap();
    let p: FARPROC = GetProcAddress(module, PCSTR(c.as_ptr() as *const u8));
    assert!(p.is_some(), "missing export {name}");
    std::mem::transmute_copy(&p.unwrap())
}

unsafe fn wr32(base: *mut u8, off: usize, v: u32) {
    (base.add(off) as *mut u32).write_volatile(v);
}
unsafe fn wr64(base: *mut u8, off: usize, v: u64) {
    (base.add(off) as *mut u64).write_volatile(v);
}
unsafe fn rd32(base: *mut u8, off: usize) -> u32 {
    (base.add(off) as *const u32).read_volatile()
}
unsafe fn rd64(base: *mut u8, off: usize) -> u64 {
    (base.add(off) as *const u64).read_volatile()
}

unsafe fn publish(
    base: *mut u8,
    session: u64,
    version: u32,
    mode: u32,
    gain_millidb: i32,
    lease: u32,
    flags: u32,
) {
    let seq = rd32(base, OFF_DESIRED_SEQ);
    let even = seq & !1;
    wr32(base, OFF_DESIRED_SEQ, even | 1);
    wr64(base, OFF_SESSION, session);
    wr32(base, OFF_DESIRED_VERSION, version);
    wr32(base, OFF_DESIRED_MODE, mode);
    wr32(base, OFF_DESIRED_GAIN, gain_millidb as u32);
    wr32(base, OFF_LEASE_MS, lease);
    wr32(base, OFF_DESIRED_FLAGS, flags);
    wr32(base, OFF_DESIRED_SEQ, even.wrapping_add(2));
}

#[implement(IAudioMediaType)]
struct TestMediaType {
    format: WAVEFORMATEX,
}

impl IAudioMediaType_Impl for TestMediaType_Impl {
    fn IsCompressedFormat(&self) -> Result<BOOL> {
        Ok(BOOL(0))
    }
    fn IsEqual(&self, _other: Option<&IAudioMediaType>) -> Result<u32> {
        Ok(1)
    }
    fn GetAudioFormat(&self) -> *mut WAVEFORMATEX {
        &self.format as *const WAVEFORMATEX as *mut WAVEFORMATEX
    }
    fn GetUncompressedAudioFormat(&self, out: *mut UNCOMPRESSEDAUDIOFORMAT) -> Result<()> {
        if out.is_null() {
            return Err(HRESULT(0x80004003u32 as i32).into());
        }
        let f = self.format;
        let v = UNCOMPRESSEDAUDIOFORMAT {
            guidFormatType: GUID::from_u128(0x0000_0003_0000_0010_8000_00AA_0038_9B71),
            dwSamplesPerFrame: u32::from(f.nChannels),
            dwBytesPerSampleContainer: 4,
            dwValidBitsPerSample: 32,
            fFramesPerSecond: f.nSamplesPerSec as f32,
            dwChannelMask: 3,
        };
        unsafe { out.write(v) };
        Ok(())
    }
}

fn media48() -> IAudioMediaType {
    TestMediaType {
        format: WAVEFORMATEX {
            wFormatTag: 3,
            nChannels: 2,
            nSamplesPerSec: 48_000,
            nAvgBytesPerSec: 384_000,
            nBlockAlign: 8,
            wBitsPerSample: 32,
            cbSize: 0,
        },
    }
    .into()
}

fn process(
    rt: &IAudioProcessingObjectRT,
    input: &[f32],
    output: &mut [f32],
    frames: u32,
) -> APO_CONNECTION_PROPERTY {
    let inp = APO_CONNECTION_PROPERTY {
        pBuffer: input.as_ptr() as usize,
        u32ValidFrameCount: frames,
        u32BufferFlags: BUFFER_VALID,
        u32Signature: 0,
    };
    let mut outp = APO_CONNECTION_PROPERTY {
        pBuffer: output.as_mut_ptr() as usize,
        u32ValidFrameCount: 0,
        u32BufferFlags: BUFFER_INVALID,
        u32Signature: 0,
    };
    let pin: *const APO_CONNECTION_PROPERTY = &inp;
    let mut pout: *mut APO_CONNECTION_PROPERTY = &mut outp;
    unsafe { rt.APOProcess(1, &pin, 1, &mut pout) };
    outp
}

fn sine(start: usize, frames: usize) -> Vec<f32> {
    let mut v = vec![0.0f32; frames * 2];
    for i in 0..frames {
        let s = 0.1 * (2.0 * std::f32::consts::PI * 1000.0 * (start + i) as f32 / 48_000.0).sin();
        v[i * 2] = s;
        v[i * 2 + 1] = -s;
    }
    v
}

fn rms(x: &[f32]) -> f64 {
    (x.iter().map(|v| f64::from(*v) * f64::from(*v)).sum::<f64>() / x.len() as f64).sqrt()
}

#[test]
fn named_shared_memory_control_and_clear_path() {
    let exe = std::env::current_exe().unwrap();
    let dir = exe.parent().and_then(|p| p.parent()).unwrap();
    let dll = dir.join("audiolens_apo.dll");
    assert!(dll.exists(), "missing DLL {}", dll.display());

    let name = format!(
        "Local\\AudioLens.ApoTest.{}.{}",
        std::process::id(),
        std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_nanos()
    );
    std::env::set_var("AUDIOLENS_APO_CONTROL_SHM", &name);
    let wide_name: Vec<u16> = name.encode_utf16().chain(Some(0)).collect();
    // SAFETY: 创建本进程私有的 128 字节可写映射页。
    let hmap: HANDLE = unsafe {
        CreateFileMappingW(
            INVALID_HANDLE_VALUE,
            None,
            PAGE_READWRITE,
            0,
            128,
            PCWSTR(wide_name.as_ptr()),
        )
    }
    .expect("CreateFileMappingW");
    let view = unsafe { MapViewOfFile(hmap, FILE_MAP_READ | FILE_MAP_WRITE, 0, 0, 128) };
    assert!(!view.Value.is_null(), "MapViewOfFile failed");
    let base = view.Value as *mut u8;
    // SAFETY: 映射页为本测试独占；按 control.h 布局初始化头部字段。
    unsafe {
        wr32(base, 0, MAGIC);
        wr32(base, 4, LAYOUT_VERSION);
    }

    let wide: Vec<u16> = dll.as_os_str().encode_wide().chain(Some(0)).collect();
    // SAFETY: 加载本工作区构建的 DLL，不注册系统组件。
    let module: HMODULE = unsafe { LoadLibraryW(PCWSTR(wide.as_ptr())) }.expect("LoadLibraryW");
    let get_class: DllGetClassObjectFn = unsafe { resolve(module, "DllGetClassObject") };
    let mut ppv: *mut c_void = ptr::null_mut();
    assert_eq!(
        unsafe { get_class(&CLSID_AUDIOLENS, &IClassFactory::IID, &mut ppv) },
        S_OK
    );
    let factory: IClassFactory = unsafe { IClassFactory::from_raw(ppv) };
    let apo: IAudioProcessingObject =
        unsafe { factory.CreateInstance::<Option<&windows::core::IUnknown>, _>(None) }.unwrap();
    drop(factory);
    let cfg: IAudioProcessingObjectConfiguration = apo.cast().unwrap();
    let rt: IAudioProcessingObjectRT = apo.cast().unwrap();
    #[repr(C)]
    struct InitBase {
        cb_size: u32,
        clsid: GUID,
    }
    let init = InitBase {
        cb_size: 20,
        clsid: CLSID_AUDIOLENS,
    };
    let bytes = unsafe { std::slice::from_raw_parts(&init as *const InitBase as *const u8, 20) };
    unsafe { apo.Initialize(bytes).unwrap() };
    let mt = media48();
    let desc = APO_CONNECTION_DESCRIPTOR {
        Type: APO_CONNECTION_BUFFER_TYPE_ALLOCATED,
        pBuffer: 0,
        u32MaxFrameCount: 2048,
        pFormat: ManuallyDrop::new(Some(mt.clone())),
        u32Signature: 0,
    };
    let pd: *const APO_CONNECTION_DESCRIPTOR = &desc;
    unsafe { cfg.LockForProcess(&[pd], &[pd]).unwrap() };

    let session = 42u64;
    let mut total = 0usize;
    // SAFETY: base 指向 128 字节有效共享块。
    unsafe { publish(base, session, 1, 1, 6000, 5000, 0) };
    let (mut tin, mut tout) = (Vec::new(), Vec::new());
    for block in 0..5 {
        let inp = sine(total, 480);
        let mut out = vec![0.0f32; inp.len()];
        process(&rt, &inp, &mut out, 480);
        if block >= 3 {
            tin.extend_from_slice(&inp);
            tout.extend_from_slice(&out);
        }
        total += 480;
    }
    assert!(rms(&tout) / rms(&tin) > 1.7);
    unsafe {
        assert_eq!(rd32(base, OFF_ACTUAL_VERSION), 1);
        assert_eq!(rd32(base, OFF_ACTUAL_MODE), 1);
        assert_eq!(rd64(base, OFF_ACTUAL_FRAME), 0);
        assert_eq!(rd64(base, OFF_ACTUAL_PROCESSED), total as u64);
        assert_eq!(rd32(base, OFF_ACTUAL_LOCK_GEN), 1);
        assert_ne!(rd32(base, OFF_ACK_SEQ), 0);
        let flags = rd32(base, OFF_ACTUAL_FLAGS);
        assert_ne!(flags & FLAG_SHARED_ATTACHED, 0);
        assert_ne!(flags & FLAG_LEASE_ACTIVE, 0);
    }

    // 共享 v2 紧急静音：锁存。
    unsafe { publish(base, session, 2, 2, 0, 200, 0) };
    let mute_frame = total as u64;
    let inp = sine(total, 480);
    let mut out = vec![1.0f32; inp.len()];
    process(&rt, &inp, &mut out, 480);
    assert!(out.iter().all(|v| *v == 0.0));
    total += 480;
    unsafe {
        assert_eq!(rd32(base, OFF_ACTUAL_VERSION), 2);
        assert_eq!(rd32(base, OFF_ACTUAL_MODE), 2);
        assert_eq!(rd64(base, OFF_ACTUAL_FRAME), mute_frame);
        assert_ne!(rd32(base, OFF_ACTUAL_FLAGS) & FLAG_EMERGENCY_LATCHED, 0);
    }
    // v3 普通共享直通（无清除标志）：不能解除紧急静音，音频保持 0。
    unsafe { publish(base, session, 3, 0, 0, 100, 0) };
    let inp = sine(total, 480);
    let mut out = vec![1.0f32; inp.len()];
    process(&rt, &inp, &mut out, 480);
    assert!(out.iter().all(|v| *v == 0.0));
    total += 480;
    unsafe {
        assert_eq!(rd32(base, OFF_ACTUAL_VERSION), 3);
        assert_eq!(rd32(base, OFF_ACTUAL_MODE), 2);
        assert_ne!(rd32(base, OFF_ACTUAL_FLAGS) & FLAG_EMERGENCY_LATCHED, 0);
    }
    // v4 显式清除标志：解除锁存并淡入直通。
    unsafe { publish(base, session, 4, 0, 0, 1000, FLAG_CLEAR_MUTE) };
    let mut audible = false;
    for block in 0..4 {
        let inp = sine(total, 480);
        let mut out = vec![0.0f32; inp.len()];
        process(&rt, &inp, &mut out, 480);
        if out.iter().any(|v| v.abs() > 0.0) {
            audible = true;
        }
        if block >= 2 {
            assert!(inp
                .iter()
                .zip(&out)
                .all(|(a, b)| a.to_bits() == b.to_bits()));
        }
        total += 480;
    }
    assert!(audible, "shared clear flag must unmute");
    unsafe {
        assert_eq!(rd32(base, OFF_ACTUAL_VERSION), 4);
        assert_eq!(rd32(base, OFF_ACTUAL_MODE), 0);
        assert_eq!(rd32(base, OFF_ACTUAL_FLAGS) & FLAG_EMERGENCY_LATCHED, 0);
        assert_eq!(rd64(base, OFF_ACTUAL_PROCESSED), total as u64);
    }

    // 共享 v5 再次静音，v6 带清除标志切回 EQ +6 dB。
    unsafe {
        publish(base, session, 5, 2, 0, 200, 0);
    }
    let inp = sine(total, 480);
    let mut out = vec![1.0f32; inp.len()];
    process(&rt, &inp, &mut out, 480);
    assert!(out.iter().all(|v| *v == 0.0));
    total += 480;
    unsafe { publish(base, session, 6, 1, 6000, 5000, FLAG_CLEAR_MUTE) };
    let (mut tin, mut tout) = (Vec::new(), Vec::new());
    for block in 0..5 {
        let inp = sine(total, 480);
        let mut out = vec![0.0f32; inp.len()];
        process(&rt, &inp, &mut out, 480);
        if block >= 3 {
            tin.extend_from_slice(&inp);
            tout.extend_from_slice(&out);
        }
        total += 480;
    }
    assert!(rms(&tout) / rms(&tin) > 1.7);
    let processed_before = total as u64;
    unsafe {
        assert_eq!(rd32(base, OFF_ACTUAL_VERSION), 6);
        assert_eq!(rd32(base, OFF_ACTUAL_MODE), 1);
        assert_eq!(rd64(base, OFF_ACTUAL_PROCESSED), processed_before);
        assert_eq!(rd32(base, OFF_ACTUAL_FLAGS) & FLAG_EMERGENCY_LATCHED, 0);
    }

    // 重新锁定：锁定代次递增，processed 跨锁定单调。
    unsafe { cfg.UnlockForProcess().unwrap() };
    unsafe { cfg.LockForProcess(&[pd], &[pd]).unwrap() };
    let inp = sine(total, 480);
    let mut out = vec![0.0f32; inp.len()];
    process(&rt, &inp, &mut out, 480);
    unsafe {
        assert_eq!(rd32(base, OFF_ACTUAL_LOCK_GEN), 2);
        assert_eq!(rd64(base, OFF_ACTUAL_PROCESSED), processed_before + 480);
    }

    drop(rt);
    drop(cfg);
    drop(apo);
    drop(mt);
    unsafe {
        let _ = UnmapViewOfFile(view);
        let _ = CloseHandle(hmap);
        let _ = FreeLibrary(module);
    }
    std::env::remove_var("AUDIOLENS_APO_CONTROL_SHM");
}
