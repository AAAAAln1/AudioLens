//! 离线端到端测试：用 Win32 LoadLibraryW/GetProcAddress 加载真实 cdylib DLL，
//! 经 DllGetClassObject 获取 COM 对象并逐帧验证 APO 生命周期、处理与控制接口。
//! 不注册 COM、不写注册表、不接触任何系统音频组件。
mod support;
use std::ffi::c_void;
use std::os::windows::ffi::OsStrExt;
use std::path::PathBuf;
use std::ptr;
use std::time::Duration;
use support::*;
use windows::core::{Interface, GUID, PCWSTR};
use windows::Win32::Foundation::{FreeLibrary, HMODULE};
use windows::Win32::Media::Audio::Apo::*;
use windows::Win32::System::Com::{CoTaskMemFree, IClassFactory};
use windows::Win32::System::LibraryLoader::LoadLibraryW;

fn dll_path() -> PathBuf {
    if let Some(p) = std::env::var_os("AUDIOLENS_APO_DLL") {
        return PathBuf::from(p);
    }
    let exe = std::env::current_exe().expect("current_exe");
    let dir = exe
        .parent()
        .and_then(|p| p.parent())
        .expect("target profile dir");
    let path = dir.join("audiolens_apo.dll");
    assert!(
        path.exists(),
        "未找到 {}；请先运行 cargo build -p audiolens-apo --offline",
        path.display()
    );
    path
}

#[test]
fn dll_offline_end_to_end() {
    let path = dll_path();
    let wide: Vec<u16> = path.as_os_str().encode_wide().chain(Some(0)).collect();
    // SAFETY: 上述已转换为 NUL 结尾 UTF-16；仅加载本工作区构建的 DLL。
    let module: HMODULE =
        unsafe { LoadLibraryW(PCWSTR(wide.as_ptr())) }.expect("LoadLibraryW failed");
    // SAFETY: 导出签名与 control.h 一致。
    let (get_class, can_unload, register, unregister, set_control, get_receipt): (
        DllGetClassObjectFn,
        DllCanUnloadNowFn,
        DllRegisterServerFn,
        DllRegisterServerFn,
        SetControlFn,
        GetReceiptFn,
    ) = unsafe {
        (
            resolve(module, "DllGetClassObject"),
            resolve(module, "DllCanUnloadNow"),
            resolve(module, "DllRegisterServer"),
            resolve(module, "DllUnregisterServer"),
            resolve(module, "AudioLensSetControl"),
            resolve(module, "AudioLensGetReceipt"),
        )
    };
    // 未实现自注册：不执行任何系统写入。
    assert_eq!(unsafe { register() }, E_NOTIMPL);
    assert_eq!(unsafe { unregister() }, E_NOTIMPL);
    assert_eq!(unsafe { can_unload() }, S_OK);
    assert_eq!(
        unsafe { get_class(ptr::null(), &IClassFactory::IID, ptr::null_mut()) },
        E_POINTER
    );
    let wrong = GUID::from_u128(0xDEAD_BEEF);
    let mut ppv: *mut c_void = ptr::null_mut();
    assert_eq!(
        unsafe { get_class(&wrong, &IClassFactory::IID, &mut ppv) },
        CLASS_E_CLASSNOTAVAILABLE
    );

    // 类厂与实例引用计数反映到 DllCanUnloadNow。
    {
        assert_eq!(
            unsafe { get_class(&CLSID_AUDIOLENS, &IClassFactory::IID, &mut ppv) },
            S_OK
        );
        assert!(!ppv.is_null());
        let factory: IClassFactory = unsafe { IClassFactory::from_raw(ppv) };
        assert_eq!(unsafe { can_unload() }, S_FALSE);
        let created: IAudioProcessingObject =
            unsafe { factory.CreateInstance::<Option<&windows::core::IUnknown>, _>(None) }.unwrap();
        assert_eq!(unsafe { can_unload() }, S_FALSE);
        drop(factory);
        assert_eq!(unsafe { can_unload() }, S_FALSE);
        // 未初始化锁定被拒绝。
        let cfg: IAudioProcessingObjectConfiguration = created.cast().unwrap();
        let mt = media(48_000, 2, 3, 32);
        let d = descriptor(&mt, 1024);
        let p: *const APO_CONNECTION_DESCRIPTOR = &d;
        assert_eq!(
            unsafe { cfg.LockForProcess(&[p], &[p]).unwrap_err().code() },
            APOERR_NOT_INITIALIZED
        );
        drop(cfg);
        drop(mt);
        drop(created);
        assert_eq!(unsafe { can_unload() }, S_OK);
    }

    // 正式功能流程。
    {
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
        assert!(apo.cast::<IAudioSystemEffects2>().is_ok());
        assert!(apo.cast::<IClassFactory>().is_err());

        // 初始化校验与重复初始化安全。
        let bad = InitBase {
            cb_size: 20,
            clsid: GUID::from_u128(0x1234),
        };
        let good = InitBase {
            cb_size: 20,
            clsid: CLSID_AUDIOLENS,
        };
        assert_eq!(
            unsafe { apo.Initialize(as_bytes(&bad)).unwrap_err().code() },
            APOERR_INVALID_APO_CLSID
        );
        assert_eq!(
            unsafe { apo.Initialize(&[]).unwrap_err().code() },
            E_INVALIDARG
        );
        unsafe { apo.Initialize(as_bytes(&good)).unwrap() };
        assert_eq!(
            unsafe { apo.Initialize(as_bytes(&good)).unwrap_err().code() },
            APOERR_ALREADY_INITIALIZED
        );
        assert_eq!(unsafe { apo.GetLatency().unwrap() }, 0);

        // 格式协商。
        let mt48 = media(48_000, 2, 3, 32);
        let mt44 = media(44_100, 1, 3, 32);
        let mt96 = media(96_000, 2, 3, 32);
        let mt32 = media(32_000, 2, 3, 32);
        let mt_pcm16 = media(48_000, 2, 1, 16);
        for m in [&mt44, &mt48, &mt96] {
            let out = unsafe { apo.IsInputFormatSupported(None, m).unwrap() };
            let raw = unsafe { out.GetAudioFormat().read_unaligned() };
            let orig = unsafe { m.GetAudioFormat().read_unaligned() };
            let (raw_rate, raw_ch) = (raw.nSamplesPerSec, raw.nChannels);
            let (orig_rate, orig_ch) = (orig.nSamplesPerSec, orig.nChannels);
            assert_eq!(raw_rate, orig_rate);
            assert_eq!(raw_ch, orig_ch);
            assert!(unsafe { apo.IsOutputFormatSupported(Some(m), m) }.is_ok());
        }
        assert_eq!(
            unsafe { apo.IsInputFormatSupported(None, &mt32).unwrap_err().code() },
            APOERR_FORMAT_NOT_SUPPORTED
        );
        assert_eq!(
            unsafe {
                apo.IsOutputFormatSupported(None, &mt_pcm16)
                    .unwrap_err()
                    .code()
            },
            APOERR_FORMAT_NOT_SUPPORTED
        );
        assert!(!unsafe {
            apo.IsInputFormatSupported(None, &mt44)
                .unwrap()
                .GetAudioFormat()
        }
        .is_null());

        // 锁定与注册属性。
        let mismatch = media(44_100, 1, 3, 32);
        let dm = descriptor(&mismatch, 1024);
        let pm: *const APO_CONNECTION_DESCRIPTOR = &dm;
        let d48 = descriptor(&mt48, 2048);
        let pd48: *const APO_CONNECTION_DESCRIPTOR = &d48;
        assert_eq!(
            unsafe { cfg.LockForProcess(&[pd48], &[pm]).unwrap_err().code() },
            APOERR_INVALID_CONNECTION_FORMAT
        );
        unsafe { cfg.LockForProcess(&[pd48], &[pd48]).unwrap() };
        assert_eq!(
            unsafe { cfg.LockForProcess(&[pd48], &[pd48]).unwrap_err().code() },
            APOERR_APO_LOCKED
        );
        let props_ptr = unsafe { apo.GetRegistrationProperties().unwrap() };
        assert!(!props_ptr.is_null());
        let props = unsafe { *props_ptr };
        assert_eq!(props.clsid, CLSID_AUDIOLENS);
        assert_eq!(props.u32NumAPOInterfaces, 4);
        assert_eq!(props.iidAPOInterfaceList[0], IAudioProcessingObject::IID);
        unsafe { CoTaskMemFree(Some(props_ptr as *const _)) };

        // 直通逐帧按位一致；异常输入清洗。
        let mut input = vec![0.0f32; 256 * 2];
        for (i, v) in input.iter_mut().enumerate() {
            *v = (i as f32 - 256.0) / 4096.0;
        }
        let mut output = vec![9.0f32; input.len()];
        let outp = process(&rt, &input, &mut output, 256, BUFFER_VALID);
        assert_eq!(outp.u32BufferFlags, BUFFER_VALID);
        assert_eq!(outp.u32ValidFrameCount, 256);
        assert!(input
            .iter()
            .zip(&output)
            .all(|(a, b)| a.to_bits() == b.to_bits()));
        let mut weird = vec![0.2f32; 16];
        weird[1] = f32::NAN;
        weird[4] = f32::INFINITY;
        weird[9] = f32::NEG_INFINITY;
        let mut out_weird = vec![7.0f32; 16];
        process(&rt, &weird, &mut out_weird, 8, BUFFER_VALID);
        for (i, v) in out_weird.iter().enumerate() {
            let expected = if weird[i].is_finite() { weird[i] } else { 0.0 };
            assert_eq!(v.to_bits(), expected.to_bits(), "sample {i}");
        }
        let mut silent_out = vec![1.0f32; 64];
        process(&rt, &[0.0f32; 64], &mut silent_out, 32, BUFFER_SILENT);
        assert!(silent_out.iter().all(|v| *v == 0.0));
        // 已处理 256 + 8 + 32 帧。
        let mut total = 296usize;

        // 控制回执初始为 S_FALSE。
        let mut rv = 0u32;
        let mut rm = 0u32;
        let mut rf = 0u64;
        assert_eq!(
            unsafe { get_receipt(apo.as_raw(), &mut rv, &mut rm, &mut rf) },
            S_FALSE
        );
        // 无效控制被拒绝且音频/回执不变。
        assert_eq!(
            unsafe { set_control(apo.as_raw(), 0, 1, 6.0, 1000) },
            E_INVALIDARG
        );
        assert_eq!(
            unsafe { set_control(apo.as_raw(), 1, 3, 6.0, 1000) },
            E_INVALIDARG
        );
        assert_eq!(
            unsafe { set_control(apo.as_raw(), 1, 1, 13.0, 1000) },
            E_INVALIDARG
        );
        assert_eq!(
            unsafe { set_control(apo.as_raw(), 1, 1, f32::NAN, 1000) },
            E_INVALIDARG
        );
        assert_eq!(
            unsafe { set_control(apo.as_raw(), 1, 1, 6.0, 0) },
            E_INVALIDARG
        );
        assert_eq!(
            unsafe { set_control(apo.as_raw(), 1, 1, 6.0, 5001) },
            E_INVALIDARG
        );

        // v1 峰值 EQ +6 dB。
        assert_eq!(unsafe { set_control(apo.as_raw(), 1, 1, 6.0, 5000) }, S_OK);
        let v1_frame = total as u64;
        let (mut tail_in, mut tail_out) = (Vec::new(), Vec::new());
        for block in 0..10 {
            let inp = sine_interleaved(48_000, 2, 1000.0, 0.1, total, 480);
            let mut out = vec![0.0f32; inp.len()];
            process(&rt, &inp, &mut out, 480, BUFFER_VALID);
            if block >= 5 {
                tail_in.extend_from_slice(&inp);
                tail_out.extend_from_slice(&out);
            }
            total += 480;
        }
        let ratio = rms(&tail_out) / rms(&tail_in);
        assert!(ratio > 1.7 && ratio < 2.3, "+6 dB ratio {ratio}");
        assert_eq!(
            unsafe { get_receipt(apo.as_raw(), &mut rv, &mut rm, &mut rf) },
            S_OK
        );
        assert_eq!((rv, rm, rf), (1, 1, v1_frame));

        // v2 改参/撤销为 -6 dB。
        assert_eq!(unsafe { set_control(apo.as_raw(), 2, 1, -6.0, 5000) }, S_OK);
        let v2_frame = total as u64;
        let (mut tail_in, mut tail_out) = (Vec::new(), Vec::new());
        for block in 0..10 {
            let inp = sine_interleaved(48_000, 2, 1000.0, 0.1, total, 480);
            let mut out = vec![0.0f32; inp.len()];
            process(&rt, &inp, &mut out, 480, BUFFER_VALID);
            if block >= 5 {
                tail_in.extend_from_slice(&inp);
                tail_out.extend_from_slice(&out);
            }
            total += 480;
        }
        let ratio = rms(&tail_out) / rms(&tail_in);
        assert!(ratio > 0.35 && ratio < 0.58, "-6 dB ratio {ratio}");
        assert_eq!(
            unsafe { get_receipt(apo.as_raw(), &mut rv, &mut rm, &mut rf) },
            S_OK
        );
        assert_eq!((rv, rm, rf), (2, 1, v2_frame));

        // v3 旁路：下一块逐样本一致。
        assert_eq!(unsafe { set_control(apo.as_raw(), 3, 0, 0.0, 5000) }, S_OK);
        let inp = sine_interleaved(48_000, 2, 1000.0, 0.1, total, 480);
        let mut out = vec![0.0f32; inp.len()];
        process(&rt, &inp, &mut out, 480, BUFFER_VALID);
        assert!(inp
            .iter()
            .zip(&out)
            .all(|(a, b)| a.to_bits() == b.to_bits()));
        assert_eq!(
            unsafe { get_receipt(apo.as_raw(), &mut rv, &mut rm, &mut rf) },
            S_OK
        );
        assert_eq!((rv, rm, rf), (3, 0, total as u64));
        total += 480;

        // v4 紧急静音：立即为 0；租约到期也不解除。
        assert_eq!(unsafe { set_control(apo.as_raw(), 4, 2, 0.0, 20) }, S_OK);
        let mute_frame = total as u64;
        let inp = sine_interleaved(48_000, 2, 1000.0, 0.2, total, 480);
        let mut out = vec![1.0f32; inp.len()];
        process(&rt, &inp, &mut out, 480, BUFFER_VALID);
        assert!(out.iter().all(|v| *v == 0.0));
        total += 480;
        std::thread::sleep(Duration::from_millis(40));
        let inp = sine_interleaved(48_000, 2, 1000.0, 0.2, total, 480);
        let mut out = vec![1.0f32; inp.len()];
        process(&rt, &inp, &mut out, 480, BUFFER_VALID);
        assert!(out.iter().all(|v| *v == 0.0));
        total += 480;
        assert_eq!(
            unsafe { get_receipt(apo.as_raw(), &mut rv, &mut rm, &mut rf) },
            S_OK
        );
        assert_eq!((rv, rm, rf), (4, 2, mute_frame));

        // v5 同进程解除静音并直通：淡入后逐样本一致。
        assert_eq!(unsafe { set_control(apo.as_raw(), 5, 0, 0.0, 1000) }, S_OK);
        for block in 0..4 {
            let inp = sine_interleaved(48_000, 2, 1000.0, 0.2, total, 480);
            let mut out = vec![0.0f32; inp.len()];
            process(&rt, &inp, &mut out, 480, BUFFER_VALID);
            if block >= 2 {
                assert!(inp
                    .iter()
                    .zip(&out)
                    .all(|(a, b)| a.to_bits() == b.to_bits()));
            }
            total += 480;
        }

        // v6 租约到期：下一块立即直通，回执模式为 0。
        assert_eq!(unsafe { set_control(apo.as_raw(), 6, 1, 9.0, 100) }, S_OK);
        for _ in 0..2 {
            let inp = sine_interleaved(48_000, 2, 1000.0, 0.1, total, 480);
            let mut out = vec![0.0f32; inp.len()];
            process(&rt, &inp, &mut out, 480, BUFFER_VALID);
            total += 480;
        }
        let inp = sine_interleaved(48_000, 2, 1000.0, 0.1, total, 480);
        let mut out = vec![0.0f32; inp.len()];
        process(&rt, &inp, &mut out, 480, BUFFER_VALID);
        assert!(rms(&out) / rms(&inp) > 2.0);
        total += 480;
        let expired_frame = total as u64;
        std::thread::sleep(Duration::from_millis(150));
        let inp = sine_interleaved(48_000, 2, 1000.0, 0.1, total, 480);
        let mut out = vec![0.0f32; inp.len()];
        process(&rt, &inp, &mut out, 480, BUFFER_VALID);
        assert!(inp
            .iter()
            .zip(&out)
            .all(|(a, b)| a.to_bits() == b.to_bits()));
        total += 480;
        assert_eq!(
            unsafe { get_receipt(apo.as_raw(), &mut rv, &mut rm, &mut rf) },
            S_OK
        );
        assert_eq!((rv, rm, rf), (6, 0, expired_frame));
        assert_eq!(
            unsafe { set_control(apo.as_raw(), 2, 0, 0.0, 1000) },
            E_INVALIDARG
        );

        // v7 限幅 +12 dB：输出有限且不超过上限。
        assert_eq!(unsafe { set_control(apo.as_raw(), 7, 1, 12.0, 5000) }, S_OK);
        let inp = sine_interleaved(48_000, 2, 1000.0, 0.9, total, 2048);
        let mut out = vec![0.0f32; inp.len()];
        process(&rt, &inp, &mut out, 2048, BUFFER_VALID);
        assert!(out
            .iter()
            .all(|v| v.is_finite() && v.abs() <= 0.891251 + 1e-5));

        // 解锁后处理输出静音且回执失效；重复解锁报错。
        unsafe { cfg.UnlockForProcess().unwrap() };
        assert_eq!(
            unsafe { cfg.UnlockForProcess().unwrap_err().code() },
            APOERR_ALREADY_UNLOCKED
        );
        assert_eq!(
            unsafe { get_receipt(apo.as_raw(), &mut rv, &mut rm, &mut rf) },
            S_FALSE
        );
        let inp = sine_interleaved(48_000, 2, 1000.0, 0.1, total, 256);
        let mut out = vec![7.0f32; inp.len()];
        let outp = process(&rt, &inp, &mut out, 256, BUFFER_VALID);
        assert_eq!(outp.u32BufferFlags, BUFFER_SILENT);
        assert!(out.iter().all(|v| *v == 0.0));

        // 重锁 44.1 kHz 单声道：既有控制（v7 EQ）保留且回执帧从 0 开始。
        lock_ok(&apo, &mt44, 1024);
        assert_eq!(
            unsafe { get_receipt(apo.as_raw(), &mut rv, &mut rm, &mut rf) },
            S_OK
        );
        assert_eq!((rv, rm, rf), (7, 1, 0));
        // 旁路后逐样本一致，再切回 EQ 生效。
        assert_eq!(unsafe { set_control(apo.as_raw(), 8, 0, 0.0, 5000) }, S_OK);
        let mut mono_in = vec![0.0f32; 480];
        for (i, v) in mono_in.iter_mut().enumerate() {
            *v = (i as f32 - 240.0) / 2048.0;
        }
        let mut mono_out = vec![0.0f32; 480];
        process(&rt, &mono_in, &mut mono_out, 480, BUFFER_VALID);
        assert!(mono_in
            .iter()
            .zip(&mono_out)
            .all(|(a, b)| a.to_bits() == b.to_bits()));
        assert_eq!(unsafe { set_control(apo.as_raw(), 9, 1, 6.0, 5000) }, S_OK);
        let (mut tail_in, mut tail_out) = (Vec::new(), Vec::new());
        for block in 0..10 {
            let inp = sine_interleaved(44_100, 1, 1000.0, 0.1, 480 + block * 512, 512);
            let mut out = vec![0.0f32; 512];
            process(&rt, &inp, &mut out, 512, BUFFER_VALID);
            if block >= 5 {
                tail_in.extend_from_slice(&inp);
                tail_out.extend_from_slice(&out);
            }
        }
        assert!(rms(&tail_out) / rms(&tail_in) > 1.7);
        drop(rt);
        drop(cfg);
        drop(apo);
        drop(mt48);
        drop(mt44);
        drop(mt96);
        drop(mt32);
        drop(mt_pcm16);
    }
    assert_eq!(unsafe { can_unload() }, S_OK);
    // SAFETY: 所有对象已释放，可安全卸载并重新加载。
    unsafe { FreeLibrary(module).unwrap() };
    let reloaded: HMODULE = unsafe { LoadLibraryW(PCWSTR(wide.as_ptr())) }.expect("reload failed");
    let can_unload2: DllCanUnloadNowFn = unsafe { resolve(reloaded, "DllCanUnloadNow") };
    assert_eq!(unsafe { can_unload2() }, S_OK);
    let get2: DllGetClassObjectFn = unsafe { resolve(reloaded, "DllGetClassObject") };
    let mut ppv2: *mut c_void = ptr::null_mut();
    assert_eq!(
        unsafe { get2(&CLSID_AUDIOLENS, &IClassFactory::IID, &mut ppv2) },
        S_OK
    );
    assert_eq!(unsafe { can_unload2() }, S_FALSE);
    let factory2: IClassFactory = unsafe { IClassFactory::from_raw(ppv2) };
    drop(factory2);
    assert_eq!(unsafe { can_unload2() }, S_OK);
    unsafe { FreeLibrary(reloaded).unwrap() };
}
