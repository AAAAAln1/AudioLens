//! PowerShell（项目根目录）。仅显式设置变量时初始化活动播放端点，结果见 L08 命令日志。
//! ```powershell
//! $env:Path='F:\trae_comp\_tools\node-v22.19.0-win-x64;'+$env:Path
//! $env:AUDIOLENS_TEST_LOOPBACK_NEGOTIATION='initialize-only'
//! try {
//!   node scripts/live/stage.mjs exec L08 cargo test --manifest-path native/Cargo.toml --locked --offline -p audiolens-engine --lib stream::negotiation -- --nocapture
//! } finally { Remove-Item Env:AUDIOLENS_TEST_LOOPBACK_NEGOTIATION }
//! ```

use super::Input;
use crate::devices::{Devices, Format, Mix};
use crate::{Fault, Result};
use sha2::{Digest, Sha256};
use windows::Win32::Media::Audio::{
    eRender, IMMDevice, IMMDeviceEnumerator, MMDeviceEnumerator, DEVICE_STATE_ACTIVE,
};
use windows::Win32::System::Com::{CoCreateInstance, CoTaskMemFree, CLSCTX_ALL};

const OPT_IN: &str = "AUDIOLENS_TEST_LOOPBACK_NEGOTIATION";

fn enabled(value: Option<&str>) -> bool {
    value == Some("initialize-only")
}

fn valid_timing(rate: u32, period: u32, buffer: u32, clock: u64) -> bool {
    period > 0 && period <= buffer && buffer <= rate && clock > 0
}

#[test]
fn shared_mix_rules() {
    let stereo = Format {
        rate: 48000,
        channels: 2,
        bits: 32,
        block_align: 8,
        float32: true,
        channel_mask: Some(3),
    };
    assert!(stereo.supported());
    assert!(Format {
        channels: 1,
        block_align: 4,
        channel_mask: None,
        ..stereo
    }
    .supported());
    assert!(!Format {
        channels: 6,
        block_align: 24,
        ..stereo
    }
    .supported());
    assert!(!Format {
        float32: false,
        ..stereo
    }
    .supported());
    assert!(!Format {
        rate: 32000,
        ..stereo
    }
    .supported());
    assert!(!Format {
        block_align: 4,
        ..stereo
    }
    .supported());
}

#[test]
fn negotiation_rules_and_optional_windows_check() {
    for value in [
        None,
        Some(""),
        Some("1"),
        Some("true"),
        Some("initialize-only "),
    ] {
        assert!(!enabled(value));
    }
    assert!(enabled(Some("initialize-only")));
    assert!(valid_timing(48000, 480, 480, 48000));
    assert!(!valid_timing(48000, 0, 480, 48000));
    assert!(!valid_timing(48000, 481, 480, 48000));
    assert!(!valid_timing(48000, 480, 48001, 48000));
    assert!(!valid_timing(48000, 480, 480, 0));

    if !enabled(std::env::var(OPT_IN).ok().as_deref()) {
        println!("rules only; real loopback NOT RUN");
        return;
    }
    run().expect("render enumeration or negotiation failed");
}

fn identifier(device: &IMMDevice) -> Result<String> {
    // 与 devices::identifier 一致，日志只使用本次枚举序号。
    let raw = unsafe { device.GetId()? };
    if raw.is_null() {
        return Err(Fault::DeviceLost);
    }
    let text = unsafe { raw.to_string() };
    unsafe { CoTaskMemFree(Some(raw.0.cast())) };
    let text = text.map_err(|_| Fault::Internal)?;
    Ok(format!("{:x}", Sha256::digest(text.as_bytes())))
}

fn check(devices: &Devices, device: &IMMDevice, index: u32) -> Result<()> {
    let id = identifier(device)?;
    let mix = devices
        .client(eRender, &id)
        .and_then(|client| Mix::of(&client).map(|mix| mix.format()));
    println!("render[{index}] mix={mix:?}");
    // 构造成功即已取得 IAudioClock 和 IAudioCaptureClient。仅保留元数据。
    let input = Input::loopback(devices, &id).inspect_err(|fault| {
        println!("render[{index}] Input::loopback failed: {fault:?}");
    })?;
    assert!(!input.stream.running, "unexpected running stream");
    let info = input.stream.info.clone();
    drop(input);
    let current = info.current;
    println!(
        "render[{index}] GetService=ok current={current:?} buffer_frames={} clock_hz={}",
        info.buffer_frames, info.clock_hz
    );
    if info.endpoint_id != id
        || current.format != mix?
        || !current.format.supported()
        || current.format.bits != 32
        || !valid_timing(
            current.format.rate,
            current.frames,
            info.buffer_frames,
            info.clock_hz,
        )
    {
        return Err(Fault::Internal);
    }
    Ok(())
}

fn run() -> Result<()> {
    let devices = Devices::new()?;
    // Devices::list 也会激活输入端点，此处只枚举活动播放端点。
    let api: IMMDeviceEnumerator =
        unsafe { CoCreateInstance(&MMDeviceEnumerator, None, CLSCTX_ALL)? };
    let endpoints = unsafe { api.EnumAudioEndpoints(eRender, DEVICE_STATE_ACTIVE)? };
    let count = unsafe { endpoints.GetCount()? };
    let (mut ok, mut unsupported, mut failed) = (0, 0, 0);
    for index in 0..count {
        let result = unsafe { endpoints.Item(index) }
            .map_err(Fault::from)
            .and_then(|device| check(&devices, &device, index));
        println!("render[{index}] result={result:?}");
        match result {
            Ok(()) => ok += 1,
            Err(Fault::Unsupported) => unsupported += 1,
            Err(_) => failed += 1,
        }
    }
    println!("render total={count} verified={ok} unsupported={unsupported} failed={failed}");
    assert!(
        ok > 0 && failed == 0 && unsupported == 0,
        "incomplete negotiation"
    );
    Ok(())
}
