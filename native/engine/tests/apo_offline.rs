//! 离线真实联调：加载本工作区构建的 audiolens_apo.dll，创建 COM 实例并持续 APOProcess，
//! 同时由 ApoHost 创建命名共享块、发布期望并只以组件实际回写生成回执。
//! 不注册 COM、不写任何系统设置、不打开 WASAPI 流。
#![cfg(windows)]

use audiolens_engine::apo_host::{ApoConfig, ApoHost, AL_APO_MODE_MUTE, AL_APO_MODE_PEAK_EQ};
use audiolens_engine::transaction::{Command, CommandArgs, Edit, TransactionReceipt};
use audiolens_engine::Fault;
use std::ffi::c_void;
use std::mem::ManuallyDrop;
use std::os::windows::ffi::OsStrExt;
use std::path::PathBuf;
use std::ptr;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};
use windows::core::{implement, Interface, Result as WinResult, GUID, HRESULT, PCSTR, PCWSTR};
use windows::Win32::Foundation::{FreeLibrary, BOOL, FARPROC, HMODULE};
use windows::Win32::Media::Audio::Apo::*;
use windows::Win32::Media::Audio::WAVEFORMATEX;
use windows::Win32::System::Com::IClassFactory;
use windows::Win32::System::LibraryLoader::{GetProcAddress, LoadLibraryW};

const CLSID_AUDIOLENS: GUID = GUID::from_u128(0xA75DDA11_5248_42DC_91CD_0D22BF70B131);
const S_OK: HRESULT = HRESULT(0);
const FRAMES: usize = 480;

type DllGetClassObjectFn =
    unsafe extern "system" fn(*const GUID, *const GUID, *mut *mut c_void) -> HRESULT;

unsafe fn resolve<T: Copy>(module: HMODULE, name: &str) -> T {
    let c = std::ffi::CString::new(name).unwrap();
    let p: FARPROC = GetProcAddress(module, PCSTR(c.as_ptr() as *const u8));
    assert!(p.is_some(), "missing export {name}");
    std::mem::transmute_copy(&p.unwrap())
}

#[implement(IAudioMediaType)]
struct TestMediaType {
    format: WAVEFORMATEX,
}

impl IAudioMediaType_Impl for TestMediaType_Impl {
    fn IsCompressedFormat(&self) -> WinResult<BOOL> {
        Ok(BOOL(0))
    }
    fn IsEqual(&self, _other: Option<&IAudioMediaType>) -> WinResult<u32> {
        Ok(1)
    }
    fn GetAudioFormat(&self) -> *mut WAVEFORMATEX {
        &self.format as *const WAVEFORMATEX as *mut WAVEFORMATEX
    }
    fn GetUncompressedAudioFormat(&self, out: *mut UNCOMPRESSEDAUDIOFORMAT) -> WinResult<()> {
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

fn dll_path() -> PathBuf {
    let exe = std::env::current_exe().unwrap();
    let dir = exe.parent().and_then(|p| p.parent()).unwrap();
    let dll = dir.join("audiolens_apo.dll");
    assert!(
        dll.exists(),
        "缺少 {}；请先离线构建 audiolens-apo（cargo build/test -p audiolens-apo --offline）",
        dll.display()
    );
    dll
}

fn sine_block() -> Vec<f32> {
    let mut v = vec![0.0f32; FRAMES * 2];
    for i in 0..FRAMES {
        let s = 0.05 * (2.0 * std::f32::consts::PI * 1000.0 * i as f32 / 48_000.0).sin();
        v[i * 2] = s;
        v[i * 2 + 1] = -s;
    }
    v
}

fn rms(x: &[f32]) -> f64 {
    (x.iter().map(|v| f64::from(*v) * f64::from(*v)).sum::<f64>() / x.len() as f64).sqrt()
}

#[derive(Default)]
struct Stats {
    ratio_bits: AtomicU64,
    exact: AtomicBool,
    processed: AtomicU64,
    error: Mutex<Option<String>>,
}

impl Stats {
    fn ratio(&self) -> f64 {
        f64::from_bits(self.ratio_bits.load(Ordering::Acquire))
    }
    fn set_ratio(&self, value: f64) {
        self.ratio_bits.store(value.to_bits(), Ordering::Release);
    }
    fn error(&self) -> Option<String> {
        self.error.lock().unwrap_or_else(|e| e.into_inner()).clone()
    }
    fn set_error(&self, message: String) {
        let mut slot = self.error.lock().unwrap_or_else(|e| e.into_inner());
        if slot.is_none() {
            *slot = Some(message);
        }
    }
}

struct Component {
    stop: Arc<AtomicBool>,
    stats: Arc<Stats>,
    handle: Option<std::thread::JoinHandle<()>>,
}

impl Component {
    fn spawn(dll: PathBuf) -> Self {
        let stop = Arc::new(AtomicBool::new(false));
        let stats = Arc::new(Stats::default());
        let ready = Arc::new(AtomicBool::new(false));
        let (stop_thread, stats_thread, ready_thread) =
            (Arc::clone(&stop), Arc::clone(&stats), Arc::clone(&ready));
        let handle = std::thread::spawn(move || {
            let outcome = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
                run_component(dll, stop_thread, Arc::clone(&stats_thread), ready_thread)
            }));
            if let Err(panic) = outcome {
                let message = panic
                    .downcast_ref::<String>()
                    .cloned()
                    .or_else(|| panic.downcast_ref::<&str>().map(|s| s.to_string()))
                    .unwrap_or_else(|| "component panicked".to_string());
                stats_thread.set_error(message);
            }
        });
        let deadline = Instant::now() + Duration::from_secs(10);
        while !ready.load(Ordering::Acquire) {
            assert!(
                Instant::now() < deadline,
                "APO 离线实例未就绪: {:?}",
                stats.error()
            );
            std::thread::sleep(Duration::from_millis(2));
        }
        if let Some(error) = stats.error() {
            panic!("APO 离线实例启动失败: {error}");
        }
        Self {
            stop,
            stats,
            handle: Some(handle),
        }
    }

    fn stop(&mut self) {
        self.stop.store(true, Ordering::Release);
        if let Some(handle) = self.handle.take() {
            let _ = handle.join();
        }
    }
}

fn run_component(dll: PathBuf, stop: Arc<AtomicBool>, stats: Arc<Stats>, ready: Arc<AtomicBool>) {
    let inner = || -> std::result::Result<(), String> {
        let wide: Vec<u16> = dll.as_os_str().encode_wide().chain(Some(0)).collect();
        let module: HMODULE = unsafe { LoadLibraryW(PCWSTR(wide.as_ptr())) }
            .map_err(|e| format!("LoadLibraryW: {e}"))?;
        let result = (|| -> std::result::Result<(), String> {
            let get_class: DllGetClassObjectFn = unsafe { resolve(module, "DllGetClassObject") };
            let mut ppv: *mut c_void = ptr::null_mut();
            if unsafe { get_class(&CLSID_AUDIOLENS, &IClassFactory::IID, &mut ppv) } != S_OK {
                return Err("DllGetClassObject failed".into());
            }
            let apo: IAudioProcessingObject = {
                let factory: IClassFactory = unsafe { IClassFactory::from_raw(ppv) };
                unsafe {
                    factory
                        .CreateInstance::<Option<&windows::core::IUnknown>, _>(None)
                        .map_err(|e| format!("CreateInstance: {e}"))?
                }
            };
            let cfg: IAudioProcessingObjectConfiguration =
                apo.cast().map_err(|e| format!("cfg: {e}"))?;
            let rt: IAudioProcessingObjectRT = apo.cast().map_err(|e| format!("rt: {e}"))?;
            #[repr(C)]
            struct InitBase {
                cb_size: u32,
                clsid: GUID,
            }
            let init = InitBase {
                cb_size: 20,
                clsid: CLSID_AUDIOLENS,
            };
            let bytes =
                unsafe { std::slice::from_raw_parts(&init as *const InitBase as *const u8, 20) };
            unsafe { apo.Initialize(bytes) }.map_err(|e| format!("Initialize: {e}"))?;
            let mt = media48();
            let desc = APO_CONNECTION_DESCRIPTOR {
                Type: APO_CONNECTION_BUFFER_TYPE_ALLOCATED,
                pBuffer: 0,
                u32MaxFrameCount: 2048,
                pFormat: ManuallyDrop::new(Some(mt.clone())),
                u32Signature: 0,
            };
            let pd: *const APO_CONNECTION_DESCRIPTOR = &desc;
            unsafe { cfg.LockForProcess(&[pd], &[pd]) }
                .map_err(|e| format!("LockForProcess: {e}"))?;

            let input = sine_block();
            let input_rms = rms(&input);
            let mut output = vec![0.0f32; input.len()];
            ready.store(true, Ordering::Release);
            while !stop.load(Ordering::Acquire) {
                let inp = APO_CONNECTION_PROPERTY {
                    pBuffer: input.as_ptr() as usize,
                    u32ValidFrameCount: FRAMES as u32,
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
                // SAFETY: 连接属性与缓冲区按 APO 约定提供且覆盖 FRAMES 帧。
                unsafe { rt.APOProcess(1, &pin, 1, &mut pout) };
                let out_rms = rms(&output);
                stats.set_ratio(out_rms / input_rms);
                let exact = input
                    .iter()
                    .zip(&output)
                    .all(|(a, b)| a.to_bits() == b.to_bits());
                stats.exact.store(exact, Ordering::Release);
                stats.processed.fetch_add(FRAMES as u64, Ordering::AcqRel);
                std::thread::sleep(Duration::from_millis(2));
            }
            unsafe { cfg.UnlockForProcess() }.map_err(|e| format!("UnlockForProcess: {e}"))?;
            drop(rt);
            drop(cfg);
            drop(apo);
            drop(mt);
            Ok(())
        })();
        unsafe {
            let _ = FreeLibrary(module);
        }
        result
    };
    if let Err(error) = inner() {
        stats.set_error(error);
        ready.store(true, Ordering::Release);
    }
}

fn unique_name(tag: &str) -> String {
    format!(
        "Local\\AudioLens.ApoOffline.{tag}.{}.{}",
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

fn wait_until<T>(timeout_ms: u64, mut probe: impl FnMut() -> Option<T>) -> T {
    static CALLS: AtomicU64 = AtomicU64::new(0);
    let call = CALLS.fetch_add(1, Ordering::Relaxed) + 1;
    let deadline = Instant::now() + Duration::from_millis(timeout_ms);
    loop {
        if let Some(value) = probe() {
            return value;
        }
        assert!(
            Instant::now() < deadline,
            "等待组件回执/状态超时（第 {call} 次等待）"
        );
        std::thread::sleep(Duration::from_millis(2));
    }
}

#[test]
fn offline_apo_host_with_real_component() {
    let dll = dll_path();
    let output = "b".repeat(64);

    // ---- 阶段 1：真实 COM APO 实例 + 共享块控制、续租、锁存与显式解除、断开直通 ----
    let name = unique_name("flow");
    std::env::set_var("AUDIOLENS_APO_CONTROL_SHM", &name);
    let config = ApoConfig {
        lease_ms: 150,
        renew_ms: 60,
        ack_timeout_ms: 800,
        attach_ttl_ms: 400,
    };
    let mut host = ApoHost::open_with(&"a".repeat(32), &output, Some(&name), config).unwrap();
    let mut component = Component::spawn(dll.clone());
    let snap = wait_until(3_000, || {
        let snap = host.snapshot_json();
        (snap["apo"]["attached"] == true).then_some(snap)
    });
    assert_eq!(snap["mode"], "apo");
    assert_eq!(snap["apo"]["reasonCode"], serde_json::Value::Null);
    let generation = snap["apo"]["generation"].as_str().unwrap().to_owned();
    assert_ne!(generation, "0");
    assert_eq!(snap["apo"]["sampleRate"], 48_000);
    assert_eq!(snap["apo"]["channels"], 2);
    assert_eq!(snap["apo"]["lockGeneration"], 1);
    assert_eq!(snap["apo"]["actualMode"], 0);

    // 参数下发：accepted 不等于生效；只有组件真实回写匹配版本后才生成回执。
    let accepted = host
        .submit(command(
            "eq-1",
            0,
            vec![("apo.eqOn", 1.0), ("apo.eqGainDb", 6.0)],
        ))
        .unwrap();
    assert!(matches!(accepted, TransactionReceipt::Accepted(_)));
    let receipt = wait_until(3_000, || host.poll().unwrap());
    assert_eq!(receipt["status"], "applied");
    assert_eq!(receipt["revision"], 1);
    assert_eq!(receipt["effectiveValues"]["apo.eqOn"], 1.0);
    assert_eq!(receipt["effectiveValues"]["apo.eqGainDb"], 6.0);
    let applied_frame: u64 = receipt["appliedFrame"].as_str().unwrap().parse().unwrap();
    assert!(applied_frame > 0);
    let apo = &receipt["apo"];
    assert_eq!(apo["attached"], true);
    assert_eq!(apo["generation"], generation.as_str());
    assert_eq!(apo["actualVersion"], apo["desiredVersion"]);
    assert_eq!(apo["actualMode"], AL_APO_MODE_PEAK_EQ);
    assert_eq!(apo["desiredMode"], AL_APO_MODE_PEAK_EQ);
    assert_eq!(apo["actualGainDb"], 6.0);
    assert_eq!(apo["sampleRate"], 48_000);
    assert_eq!(apo["channels"], 2);
    assert_eq!(apo["emergencyLatched"], false);
    assert_eq!(apo["leaseActive"], true);
    assert!(
        apo["actualProcessed"]
            .as_str()
            .unwrap()
            .parse::<u64>()
            .unwrap()
            > 0
    );
    assert!(apo["actualFrame"].as_str().unwrap().parse::<u64>().is_ok());
    let after = host.snapshot_json();
    assert_eq!(after["revision"], 1);
    assert_eq!(after["params"]["apo.eqOn"], 1.0);
    assert_eq!(after["params"]["apo.eqGainDb"], 6.0);
    assert!(after["frame"].as_str().unwrap().parse::<u64>().unwrap() >= applied_frame);
    wait_until(2_000, || {
        if let Some(error) = component.stats.error() {
            panic!("component error: {error}");
        }
        (component.stats.ratio() > 1.7).then_some(())
    });
    assert!(component.stats.error().is_none());

    // 租约续期：宿主周期发布新版本，组件回写跟随新版本且仍在处理（非直通）。
    let before_renew = host.snapshot_json()["apo"]["desiredVersion"]
        .as_u64()
        .unwrap();
    let renewed = wait_until(2_000, || {
        let _ = host.poll().unwrap();
        let snap = host.snapshot_json();
        let desired = snap["apo"]["desiredVersion"].as_u64().unwrap();
        (desired > before_renew && snap["apo"]["actualVersion"] == snap["apo"]["desiredVersion"])
            .then_some(snap)
    });
    assert_eq!(renewed["apo"]["actualMode"], AL_APO_MODE_PEAK_EQ);
    assert_eq!(renewed["apo"]["leaseActive"], true);
    wait_until(2_000, || (component.stats.ratio() > 1.7).then_some(()));

    // 紧急静音：组件锁存，正常命令被拒且不会被自动续租/普通路径解除。
    let mute_frame = host.emergency_mute().unwrap();
    assert!(mute_frame > 0);
    let muted = host.snapshot_json();
    assert_eq!(muted["emergency"], true);
    assert_eq!(muted["apo"]["actualMode"], AL_APO_MODE_MUTE);
    assert_eq!(muted["apo"]["emergencyLatched"], true);
    wait_until(1_000, || (component.stats.ratio() < 1e-9).then_some(()));
    let revision_before = muted["revision"].clone();
    let version_before = muted["apo"]["desiredVersion"].clone();
    assert_eq!(
        host.submit(command("while-muted", 1, vec![("apo.eqOn", 0.0)]))
            .unwrap_err(),
        Fault::RevisionConflict
    );
    for _ in 0..10 {
        let _ = host.poll().unwrap();
        std::thread::sleep(Duration::from_millis(8));
    }
    let still = host.snapshot_json();
    assert_eq!(still["emergency"], true);
    assert_eq!(still["apo"]["emergencyLatched"], true);
    assert_eq!(still["apo"]["actualMode"], AL_APO_MODE_MUTE);
    assert_eq!(still["revision"], revision_before);
    assert_eq!(still["apo"]["desiredVersion"], version_before);
    assert!(component.stats.ratio() < 1e-9);

    // 显式确认解除：缺少确认被拒且状态不变；确认后携带解除标志并恢复已确认调音。
    assert_eq!(
        host.clear_emergency_mute(false).unwrap_err(),
        Fault::InvalidParam
    );
    assert_eq!(host.snapshot_json()["apo"]["emergencyLatched"], true);
    let cleared_frame = host.clear_emergency_mute(true).unwrap();
    assert!(cleared_frame > 0);
    let cleared = host.snapshot_json();
    assert_eq!(cleared["emergency"], false);
    assert_eq!(cleared["apo"]["emergencyLatched"], false);
    assert_eq!(cleared["apo"]["desiredMode"], AL_APO_MODE_PEAK_EQ);
    assert_eq!(cleared["apo"]["actualMode"], AL_APO_MODE_PEAK_EQ);
    assert_eq!(cleared["apo"]["actualGainDb"], 6.0);
    wait_until(2_000, || (component.stats.ratio() > 1.7).then_some(()));
    // 解除后的后续续租只使用普通版本（无解除标志），由下一阶段与单测覆盖标志位。
    wait_until(2_000, || {
        let _ = host.poll().unwrap();
        let snap = host.snapshot_json();
        (snap["apo"]["actualVersion"] == snap["apo"]["desiredVersion"]
            && snap["apo"]["desiredVersion"].as_u64().unwrap()
                > cleared["apo"]["desiredVersion"].as_u64().unwrap())
        .then_some(())
    });

    // 断开/关闭：发布直通（不带解除标志），组件回到原声直通。
    host.shutdown();
    wait_until(2_000, || {
        let snap = host.snapshot_json();
        (component.stats.exact.load(Ordering::Acquire)
            && snap["apo"]["actualMode"] == 0
            && snap["apo"]["leaseActive"] == false)
            .then_some(())
    });
    assert!((component.stats.ratio() - 1.0).abs() < 1e-6);
    drop(host);
    component.stop();
    assert!(
        component.stats.error().is_none(),
        "{:?}",
        component.stats.error()
    );

    // ---- 阶段 2：租约过期后组件自动直通（宿主不续租、不冒充生效） ----
    let name2 = unique_name("lease");
    std::env::set_var("AUDIOLENS_APO_CONTROL_SHM", &name2);
    let config2 = ApoConfig {
        lease_ms: 100,
        renew_ms: 0,
        ack_timeout_ms: 800,
        attach_ttl_ms: 400,
    };
    let mut host2 = ApoHost::open_with(&"a".repeat(32), &output, Some(&name2), config2).unwrap();
    let mut component2 = Component::spawn(dll);
    wait_until(3_000, || {
        let snap = host2.snapshot_json();
        (snap["apo"]["attached"] == true).then_some(snap)
    });
    host2
        .submit(command(
            "eq-2",
            0,
            vec![("apo.eqOn", 1.0), ("apo.eqGainDb", 6.0)],
        ))
        .unwrap();
    let receipt2 = wait_until(3_000, || host2.poll().unwrap());
    assert_eq!(receipt2["status"], "applied");
    wait_until(2_000, || (component2.stats.ratio() > 1.7).then_some(()));
    // 超过租约不续租：组件下一块自动退回直通，实际模式回写为 0。
    std::thread::sleep(Duration::from_millis(160));
    wait_until(1_500, || {
        let snap = host2.snapshot_json();
        (component2.stats.exact.load(Ordering::Acquire)
            && snap["apo"]["actualMode"] == 0
            && snap["apo"]["leaseActive"] == false)
            .then_some(())
    });
    let expired = host2.snapshot_json();
    assert_eq!(expired["apo"]["desiredMode"], AL_APO_MODE_PEAK_EQ);
    assert_eq!(expired["apo"]["actualMode"], 0);
    assert_eq!(expired["apo"]["emergencyLatched"], false);
    assert!((component2.stats.ratio() - 1.0).abs() < 1e-6);
    drop(host2);
    component2.stop();
    assert!(
        component2.stats.error().is_none(),
        "{:?}",
        component2.stats.error()
    );

    // ---- 阶段 3：组件不存在/未加载时如实报告未接入，命令不成功 ----
    let name3 = unique_name("absent");
    std::env::set_var("AUDIOLENS_APO_CONTROL_SHM", &name3);
    let mut absent =
        ApoHost::open_with(&"a".repeat(32), &output, Some(&name3), ApoConfig::default()).unwrap();
    let snap = absent.snapshot_json();
    assert_eq!(snap["mode"], "apo");
    assert_eq!(snap["state"], "running");
    assert_eq!(snap["apo"]["attached"], false);
    assert_eq!(snap["apo"]["reasonCode"], "APO_NOT_LOADED");
    assert_eq!(snap["apo"]["generation"], "0");
    assert_eq!(snap["apo"]["emergencyLatched"], false);
    assert_eq!(snap["params"]["apo.eqOn"], 0.0);
    assert_eq!(snap["params"]["apo.eqGainDb"], 0.0);
    assert_eq!(snap["revision"], 0);
    assert_eq!(snap["frame"], "0");
    assert_eq!(
        absent
            .submit(command(
                "absent-valid",
                0,
                vec![("apo.eqOn", 1.0), ("apo.eqGainDb", 3.0)]
            ))
            .unwrap_err(),
        Fault::Unsupported
    );
    assert_eq!(
        absent
            .submit(command("absent-invalid", 0, vec![("apo.eqGainDb", 12.1)]))
            .unwrap_err(),
        Fault::InvalidParam
    );
    assert_eq!(absent.emergency_mute().unwrap_err(), Fault::Unsupported);
    assert_eq!(
        absent.clear_emergency_mute(false).unwrap_err(),
        Fault::InvalidParam
    );
    assert_eq!(
        absent.clear_emergency_mute(true).unwrap_err(),
        Fault::Unsupported
    );
    assert!(absent.poll().unwrap().is_none());
    let unchanged = absent.snapshot_json();
    assert_eq!(unchanged["revision"], 0);
    assert_eq!(unchanged["params"], snap["params"]);
    assert_eq!(unchanged["apo"]["desiredVersion"], 1);
    assert_eq!(unchanged["frame"], "0");
    std::env::remove_var("AUDIOLENS_APO_CONTROL_SHM");
}
