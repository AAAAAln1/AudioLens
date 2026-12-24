//! crate 内单测：格式协商、COM 生命周期与实时处理逐帧断言。
use crate::format::{
    parse_media_type, parse_waveformat, FormatInfo, ALLOWED_RATES, KSDATAFORMAT_SUBTYPE_IEEE_FLOAT,
};
use crate::ids::*;
use crate::test_util::*;
use std::ptr;
use std::time::Duration;
use windows::core::{ComObject, Interface, GUID};
use windows::Win32::Foundation::HANDLE;
use windows::Win32::Media::Audio::Apo::*;
use windows::Win32::Media::Audio::WAVEFORMATEX;
use windows::Win32::System::Com::{CoTaskMemFree, IClassFactory};

#[test]
fn format_accepts_only_float_supported_rates_and_channels() {
    fn wfx(
        tag: u16,
        channels: u16,
        rate: u32,
        bits: u16,
        align: u16,
        avg: u32,
        cb: u16,
    ) -> WAVEFORMATEX {
        WAVEFORMATEX {
            wFormatTag: tag,
            nChannels: channels,
            nSamplesPerSec: rate,
            nAvgBytesPerSec: avg,
            nBlockAlign: align,
            wBitsPerSample: bits,
            cbSize: cb,
        }
    }
    for rate in ALLOWED_RATES {
        for channels in [1u16, 2] {
            let f = wfx(
                3,
                channels,
                rate,
                32,
                channels * 4,
                rate * u32::from(channels * 4),
                0,
            );
            assert_eq!(parse_waveformat(&f), Some(FormatInfo { rate, channels }));
        }
    }
    let bad = [
        wfx(1, 2, 48_000, 16, 4, 192_000, 0),
        wfx(3, 2, 32_000, 32, 8, 256_000, 0),
        wfx(3, 2, 192_000, 32, 8, 1_536_000, 0),
        wfx(3, 3, 48_000, 32, 12, 576_000, 0),
        wfx(3, 2, 48_000, 24, 8, 384_000, 0),
        wfx(3, 2, 48_000, 32, 4, 384_000, 0),
        wfx(3, 2, 48_000, 32, 8, 384_000, 5),
        wfx(3, 2, 48_000, 32, 8, 123, 0),
    ];
    for (i, f) in bad.iter().enumerate() {
        assert_eq!(parse_waveformat(f), None, "bad format {i}");
    }
    assert_eq!(parse_waveformat(ptr::null()), None);

    // WAVEFORMATEXTENSIBLE：仅接受 IEEE float 子类型与 32 位有效位。
    let mut ext = [0u8; 40];
    unsafe {
        (ext.as_mut_ptr().add(0) as *mut u16).write_unaligned(0xFFFE);
        (ext.as_mut_ptr().add(2) as *mut u16).write_unaligned(2);
        (ext.as_mut_ptr().add(4) as *mut u32).write_unaligned(48_000);
        (ext.as_mut_ptr().add(8) as *mut u32).write_unaligned(384_000);
        (ext.as_mut_ptr().add(12) as *mut u16).write_unaligned(8);
        (ext.as_mut_ptr().add(14) as *mut u16).write_unaligned(32);
        (ext.as_mut_ptr().add(16) as *mut u16).write_unaligned(22);
        (ext.as_mut_ptr().add(18) as *mut u16).write_unaligned(32);
        (ext.as_mut_ptr().add(24) as *mut GUID).write_unaligned(KSDATAFORMAT_SUBTYPE_IEEE_FLOAT);
    }
    let p = ext.as_ptr() as *const WAVEFORMATEX;
    assert_eq!(
        parse_waveformat(p),
        Some(FormatInfo {
            rate: 48_000,
            channels: 2
        })
    );
    unsafe { (ext.as_mut_ptr().add(18) as *mut u16).write_unaligned(24) };
    assert_eq!(parse_waveformat(p), None);
    unsafe {
        (ext.as_mut_ptr().add(18) as *mut u16).write_unaligned(32);
        (ext.as_mut_ptr().add(24) as *mut GUID).write_unaligned(GUID::from_u128(1));
    }
    assert_eq!(parse_waveformat(p), None);

    let mt = media(FormatInfo {
        rate: 44_100,
        channels: 2,
    });
    assert_eq!(
        parse_media_type(&mt),
        Some(FormatInfo {
            rate: 44_100,
            channels: 2
        })
    );
    let mt_same = media(FormatInfo {
        rate: 44_100,
        channels: 2,
    });
    let mt_diff = media(FormatInfo {
        rate: 48_000,
        channels: 1,
    });
    unsafe {
        assert_eq!(mt.IsCompressedFormat().unwrap().0, 0);
        assert_eq!(mt.IsEqual(&mt_same).unwrap(), 0);
        assert_eq!(mt.IsEqual(&mt_diff).unwrap(), 1);
        let mut raw = UNCOMPRESSEDAUDIOFORMAT::default();
        mt.GetUncompressedAudioFormat(&mut raw).unwrap();
        assert_eq!(raw.dwSamplesPerFrame, 2);
        assert_eq!(raw.dwBytesPerSampleContainer, 4);
        assert_eq!(raw.dwValidBitsPerSample, 32);
        assert_eq!(raw.fFramesPerSecond, 44_100.0);
        assert!(!mt.GetAudioFormat().is_null());
    }
}

#[test]
fn com_lifecycle_initialization_locking_and_formats() {
    let apo = crate::apo::create_object();
    let cfg: IAudioProcessingObjectConfiguration = apo.cast().unwrap();
    assert!(apo.cast::<IAudioProcessingObjectRT>().is_ok());
    assert!(apo.cast::<IAudioSystemEffects>().is_ok());
    assert!(apo.cast::<IAudioSystemEffects2>().is_ok());
    assert!(apo.cast::<IClassFactory>().is_err());
    let mt = media(FormatInfo {
        rate: 48_000,
        channels: 2,
    });
    let desc = descriptor(&mt, 2048);
    let p: *const APO_CONNECTION_DESCRIPTOR = &desc;
    unsafe {
        assert_eq!(
            cfg.LockForProcess(&[p], &[p]).unwrap_err().code(),
            APOERR_NOT_INITIALIZED
        );
    }
    let bad = init_data(20, GUID::from_u128(0x1234));
    let small = init_data(12, CLSID_AUDIOLENS);
    let big = init_data(28, CLSID_AUDIOLENS);
    let data = init_data(20, CLSID_AUDIOLENS);
    unsafe {
        assert_eq!(apo.Initialize(&[]).unwrap_err().code(), E_INVALIDARG);
        assert_eq!(
            apo.Initialize(as_bytes(&small)).unwrap_err().code(),
            E_INVALIDARG
        );
        assert_eq!(
            apo.Initialize(as_bytes(&big)).unwrap_err().code(),
            E_INVALIDARG
        );
        assert_eq!(
            apo.Initialize(as_bytes(&bad)).unwrap_err().code(),
            APOERR_INVALID_APO_CLSID
        );
        apo.Initialize(as_bytes(&data)).unwrap();
        assert_eq!(
            apo.Initialize(as_bytes(&data)).unwrap_err().code(),
            APOERR_ALREADY_INITIALIZED
        );
        assert_eq!(
            apo.Initialize(&[]).unwrap_err().code(),
            APOERR_ALREADY_INITIALIZED
        );
    }
    assert_eq!(unsafe { apo.GetLatency().unwrap() }, 0);
    assert_eq!(unsafe { apo.GetInputChannelCount().unwrap() }, 2);

    // 注册属性与接口列表。
    let props_ptr = unsafe { apo.GetRegistrationProperties().unwrap() };
    assert!(!props_ptr.is_null());
    let props = unsafe { *props_ptr };
    assert_eq!(props.clsid, CLSID_AUDIOLENS);
    assert_eq!(props.Flags, APO_FLAG_DEFAULT);
    assert_eq!(props.u32MaxInputConnections, 1);
    assert_eq!(props.u32MaxOutputConnections, 1);
    assert_eq!(props.u32NumAPOInterfaces, 4);
    assert_eq!(props.iidAPOInterfaceList[0], IAudioProcessingObject::IID);
    let friendly: Vec<u16> = props
        .szFriendlyName
        .iter()
        .copied()
        .take_while(|c| *c != 0)
        .collect();
    assert!(String::from_utf16(&friendly).unwrap().contains("AudioLens"));
    let tail = unsafe {
        (props_ptr as *const u8).add(std::mem::size_of::<APO_REG_PROPERTIES>()) as *const GUID
    };
    unsafe {
        assert_eq!(*tail, IAudioProcessingObjectConfiguration::IID);
        assert_eq!(*tail.add(1), IAudioProcessingObjectRT::IID);
        assert_eq!(*tail.add(2), IAudioSystemEffects2::IID);
        CoTaskMemFree(Some(props_ptr as *const _));
    }
    let effects: IAudioSystemEffects2 = apo.cast().unwrap();
    let (mut ids, mut count) = (ptr::null_mut::<GUID>(), 0u32);
    unsafe {
        effects
            .GetEffectsList(&mut ids, &mut count, HANDLE::default())
            .unwrap()
    };
    assert_eq!(count, 1);
    assert_eq!(unsafe { *ids }, CLSID_AUDIOLENS);
    unsafe { CoTaskMemFree(Some(ids as *const _)) };

    // 格式协商：接受 44.1/48/96 kHz 单/双声道 float，拒绝其他格式。
    for (rate, ch) in [(44_100u32, 1u16), (48_000, 2), (96_000, 2), (96_000, 1)] {
        let info = FormatInfo { rate, channels: ch };
        let mt = media(info);
        let out = unsafe { apo.IsInputFormatSupported(None, &mt).unwrap() };
        assert_eq!(parse_media_type(&out), Some(info));
        let out = unsafe { apo.IsOutputFormatSupported(Some(&mt), &mt).unwrap() };
        assert_eq!(parse_media_type(&out), Some(info));
    }
    let bad_rate = media(FormatInfo {
        rate: 32_000,
        channels: 2,
    });
    let mismatch = media(FormatInfo {
        rate: 44_100,
        channels: 1,
    });
    let good = media(FormatInfo {
        rate: 48_000,
        channels: 2,
    });
    unsafe {
        assert_eq!(
            apo.IsInputFormatSupported(None, &bad_rate)
                .unwrap_err()
                .code(),
            APOERR_FORMAT_NOT_SUPPORTED
        );
        assert_eq!(
            apo.IsOutputFormatSupported(Some(&mismatch), &good)
                .unwrap_err()
                .code(),
            APOERR_FORMAT_NOT_SUPPORTED
        );
        assert_eq!(
            apo.IsInputFormatSupported(None, None).unwrap_err().code(),
            APOERR_FORMAT_NOT_SUPPORTED
        );
    }

    // 锁定错误路径。
    let zero = descriptor(&mt, 0);
    let pz: *const APO_CONNECTION_DESCRIPTOR = &zero;
    let mismatch_desc = descriptor(&mismatch, 1024);
    let pm: *const APO_CONNECTION_DESCRIPTOR = &mismatch_desc;
    let null_fmt = APO_CONNECTION_DESCRIPTOR {
        Type: APO_CONNECTION_BUFFER_TYPE_ALLOCATED,
        pBuffer: 0,
        u32MaxFrameCount: 1024,
        pFormat: std::mem::ManuallyDrop::new(None),
        u32Signature: 0,
    };
    let pn: *const APO_CONNECTION_DESCRIPTOR = &null_fmt;
    unsafe {
        assert_eq!(
            cfg.LockForProcess(&[], &[p]).unwrap_err().code(),
            APOERR_NUM_CONNECTIONS_INVALID
        );
        assert_eq!(
            cfg.LockForProcess(&[p, p], &[p]).unwrap_err().code(),
            APOERR_NUM_CONNECTIONS_INVALID
        );
        assert_eq!(
            cfg.LockForProcess(&[ptr::null()], &[p]).unwrap_err().code(),
            E_POINTER
        );
        assert_eq!(
            cfg.LockForProcess(&[p], &[pz]).unwrap_err().code(),
            APOERR_INVALID_OUTPUT_MAXFRAMECOUNT
        );
        assert_eq!(
            cfg.LockForProcess(&[p], &[pm]).unwrap_err().code(),
            APOERR_INVALID_CONNECTION_FORMAT
        );
        assert_eq!(
            cfg.LockForProcess(&[pn], &[p]).unwrap_err().code(),
            APOERR_FORMAT_NOT_SUPPORTED
        );
    }

    unsafe { cfg.LockForProcess(&[p], &[p]).unwrap() };
    assert_eq!(unsafe { apo.GetInputChannelCount().unwrap() }, 2);
    let com = ComObject::<crate::apo::AudioLensApo>::cast_from(&apo).unwrap();
    let inner = &com.get().inner;
    use std::sync::atomic::Ordering as O;
    assert_eq!(inner.input_rate.load(O::Acquire), 48_000);
    assert_eq!(inner.input_channels.load(O::Acquire), 2);
    assert_eq!(inner.output_rate.load(O::Acquire), 48_000);
    assert_eq!(inner.output_channels.load(O::Acquire), 2);
    assert_eq!(inner.input_max_frames.load(O::Acquire), 2048);
    assert_eq!(inner.output_max_frames.load(O::Acquire), 2048);
    assert_eq!(inner.lock_epoch.load(O::Acquire), 1);
    unsafe {
        assert_eq!(
            cfg.LockForProcess(&[p], &[p]).unwrap_err().code(),
            APOERR_APO_LOCKED
        );
        apo.Reset().unwrap();
        apo.Reset().unwrap();
        cfg.UnlockForProcess().unwrap();
        assert_eq!(
            cfg.UnlockForProcess().unwrap_err().code(),
            APOERR_ALREADY_UNLOCKED
        );
    }
    assert!(inner.receipt.read().is_none());

    // 重新锁定不同格式：记录更新，锁定代次递增。
    let mono44 = media(FormatInfo {
        rate: 44_100,
        channels: 1,
    });
    let d44 = descriptor(&mono44, 512);
    let p44: *const APO_CONNECTION_DESCRIPTOR = &d44;
    unsafe { cfg.LockForProcess(&[p44], &[p44]).unwrap() };
    assert_eq!(unsafe { apo.GetInputChannelCount().unwrap() }, 1);
    assert_eq!(inner.input_rate.load(O::Acquire), 44_100);
    assert_eq!(inner.input_channels.load(O::Acquire), 1);
    assert_eq!(inner.output_max_frames.load(O::Acquire), 512);
    assert_eq!(inner.lock_epoch.load(O::Acquire), 2);
    unsafe { cfg.UnlockForProcess().unwrap() };
}

#[test]
fn passthrough_eq_mute_undo_and_lease_expiry() {
    let apo = initialized_apo();
    let rate = 48_000u32;
    lock_ok(&apo, FormatInfo { rate, channels: 2 }, 2048);

    // 直通：逐样本按位一致。
    let mut input = vec![0.0f32; 256 * 2];
    for (i, v) in input.iter_mut().enumerate() {
        *v = ((i as f32) - 128.0) / 2048.0;
    }
    let mut output = vec![f32::NAN; input.len()];
    let outp = process(&apo, &input, &mut output, 256, BUFFER_VALID);
    assert_eq!(outp.u32BufferFlags, BUFFER_VALID);
    assert_eq!(outp.u32ValidFrameCount, 256);
    for (a, b) in input.iter().zip(&output) {
        assert_eq!(a.to_bits(), b.to_bits());
    }

    // 静音标志输入与非有限值隔离。
    let mut output = vec![1.0f32; 64 * 2];
    process(&apo, &[0.0f32; 128], &mut output, 64, BUFFER_SILENT);
    assert!(output.iter().all(|v| *v == 0.0));
    let mut weird = vec![0.25f32; 8 * 2];
    weird[2] = f32::NAN;
    weird[5] = f32::INFINITY;
    weird[7] = f32::NEG_INFINITY;
    let mut out_weird = vec![9.0f32; 16];
    process(&apo, &weird, &mut out_weird, 8, BUFFER_VALID);
    for (i, v) in out_weird.iter().enumerate() {
        let expected = if weird[i].is_finite() { weird[i] } else { 0.0 };
        assert_eq!(v.to_bits(), expected.to_bits(), "sample {i}");
    }

    assert_eq!(receipt(&apo), None);
    let mut total = 256 + 64 + 8;

    // 峰值 EQ +6 dB：1 kHz 增益约 2 倍（理论 1.995）。
    assert_eq!(set_control(&apo, 1, MODE_PEAK_EQ, 6.0, 5000), S_OK);
    let mut processed = 0usize;
    let (mut tail_in, mut tail_out) = (Vec::new(), Vec::new());
    while processed < 4800 {
        let inp = sine_interleaved(rate, 2, 1000.0, 0.1, total + processed, 480);
        let mut out = vec![0.0f32; inp.len()];
        process(&apo, &inp, &mut out, 480, BUFFER_VALID);
        if processed >= 2400 {
            tail_in.extend_from_slice(&inp);
            tail_out.extend_from_slice(&out);
        }
        processed += 480;
    }
    total += processed;
    let ratio = rms(&tail_out) / rms(&tail_in);
    assert!(ratio > 1.7 && ratio < 2.3, "+6 dB ratio {ratio}");
    assert_eq!(receipt(&apo), Some((1, MODE_PEAK_EQ, 328)));

    // 无效控制被拒绝，音频与回执不变。
    for (v, m, g, l) in [
        (1, MODE_PEAK_EQ, 6.0, 1000),
        (2, 3, 0.0, 1000),
        (2, MODE_PEAK_EQ, f32::NAN, 1000),
        (2, MODE_PEAK_EQ, 13.0, 1000),
        (2, MODE_PEAK_EQ, 6.0, 0),
        (2, MODE_PEAK_EQ, 6.0, 5001),
    ] {
        assert_eq!(
            set_control(&apo, v, m, g, l),
            E_INVALIDARG,
            "{:?}",
            (v, m, g, l)
        );
    }
    let inp = sine_interleaved(rate, 2, 1000.0, 0.1, total, 480);
    let mut out = vec![0.0f32; inp.len()];
    process(&apo, &inp, &mut out, 480, BUFFER_VALID);
    let bad_ratio = rms(&out) / rms(&inp);
    assert!(
        bad_ratio > 1.7 && bad_ratio < 2.3,
        "audio changed: {bad_ratio}"
    );
    assert_eq!(receipt(&apo), Some((1, MODE_PEAK_EQ, 328)));
    total += 480;

    // 撤销/改参：v2 -6 dB。
    assert_eq!(set_control(&apo, 2, MODE_PEAK_EQ, -6.0, 5000), S_OK);
    let first_v2_frame = total as u64;
    let mut processed = 0usize;
    let (mut tail_in, mut tail_out) = (Vec::new(), Vec::new());
    while processed < 4800 {
        let inp = sine_interleaved(rate, 2, 1000.0, 0.1, total + processed, 480);
        let mut out = vec![0.0f32; inp.len()];
        process(&apo, &inp, &mut out, 480, BUFFER_VALID);
        if processed >= 2400 {
            tail_in.extend_from_slice(&inp);
            tail_out.extend_from_slice(&out);
        }
        processed += 480;
    }
    total += processed;
    let ratio = rms(&tail_out) / rms(&tail_in);
    assert!(ratio > 0.35 && ratio < 0.58, "-6 dB ratio {ratio}");
    assert_eq!(receipt(&apo), Some((2, MODE_PEAK_EQ, first_v2_frame)));

    // 旁路：v3 直通下一块逐样本一致。
    assert_eq!(set_control(&apo, 3, MODE_PASSTHROUGH, 0.0, 5000), S_OK);
    let inp = sine_interleaved(rate, 2, 1000.0, 0.1, total, 480);
    let mut out = vec![0.0f32; inp.len()];
    process(&apo, &inp, &mut out, 480, BUFFER_VALID);
    assert!(inp
        .iter()
        .zip(&out)
        .all(|(a, b)| a.to_bits() == b.to_bits()));
    assert_eq!(receipt(&apo), Some((3, MODE_PASSTHROUGH, total as u64)));
    total += 480;

    // 紧急静音：立即输出 0；租约过期也不解除。
    assert_eq!(set_control(&apo, 4, MODE_MUTE, 0.0, 20), S_OK);
    let first_mute_frame = total as u64;
    let inp = sine_interleaved(rate, 2, 1000.0, 0.2, total, 480);
    let mut out = vec![1.0f32; inp.len()];
    process(&apo, &inp, &mut out, 480, BUFFER_VALID);
    assert!(out.iter().all(|v| *v == 0.0));
    assert_eq!(receipt(&apo), Some((4, MODE_MUTE, first_mute_frame)));
    total += 480;
    std::thread::sleep(Duration::from_millis(40));
    let inp = sine_interleaved(rate, 2, 1000.0, 0.2, total, 480);
    let mut out = vec![1.0f32; inp.len()];
    process(&apo, &inp, &mut out, 480, BUFFER_VALID);
    assert!(
        out.iter().all(|v| *v == 0.0),
        "lease must not clear emergency mute"
    );
    assert_eq!(receipt(&apo), Some((4, MODE_MUTE, first_mute_frame)));
    total += 480;

    // 同进程解除静音：淡入 20 ms 后恢复逐样本直通。
    assert_eq!(set_control(&apo, 5, MODE_PASSTHROUGH, 0.0, 1000), S_OK);
    let mut fade_total = 0usize;
    while fade_total < 1440 {
        let inp = sine_interleaved(rate, 2, 1000.0, 0.2, total + fade_total, 480);
        let mut out = vec![0.0f32; inp.len()];
        process(&apo, &inp, &mut out, 480, BUFFER_VALID);
        assert!(out.iter().all(|v| v.is_finite() && v.abs() <= 0.2001));
        if fade_total >= 960 {
            assert!(
                inp.iter()
                    .zip(&out)
                    .all(|(a, b)| a.to_bits() == b.to_bits()),
                "after fade-in must be bit-exact passthrough"
            );
        }
        fade_total += 480;
    }
    total += fade_total;

    // 租约过期：v6 EQ 在到期后的下一块立即直通。
    assert_eq!(set_control(&apo, 6, MODE_PEAK_EQ, 9.0, 100), S_OK);
    let eq_start = total as u64;
    for _ in 0..2 {
        let inp = sine_interleaved(rate, 2, 1000.0, 0.1, total, 480);
        let mut out = vec![0.0f32; inp.len()];
        process(&apo, &inp, &mut out, 480, BUFFER_VALID);
        total += 480;
    }
    assert_eq!(receipt(&apo), Some((6, MODE_PEAK_EQ, eq_start)));
    let inp = sine_interleaved(rate, 2, 1000.0, 0.1, total, 480);
    let mut out = vec![0.0f32; inp.len()];
    process(&apo, &inp, &mut out, 480, BUFFER_VALID);
    assert!(
        rms(&out) / rms(&inp) > 2.0,
        "EQ should be boosted before lease expiry"
    );
    total += 480;
    let expired_frame = total as u64;
    std::thread::sleep(Duration::from_millis(150));
    let inp = sine_interleaved(rate, 2, 1000.0, 0.1, total, 480);
    let mut out = vec![0.0f32; inp.len()];
    process(&apo, &inp, &mut out, 480, BUFFER_VALID);
    assert!(
        inp.iter()
            .zip(&out)
            .all(|(a, b)| a.to_bits() == b.to_bits()),
        "lease expiry must return to exact passthrough on next block"
    );
    assert_eq!(receipt(&apo), Some((6, MODE_PASSTHROUGH, expired_frame)));
    total += 480;
    assert_eq!(
        set_control(&apo, 3, MODE_PASSTHROUGH, 0.0, 1000),
        E_INVALIDARG
    );

    // 输出限幅：+12 dB 大幅信号输出有限且不超过上限。
    assert_eq!(set_control(&apo, 7, MODE_PEAK_EQ, 12.0, 5000), S_OK);
    let inp = sine_interleaved(rate, 2, 1000.0, 0.9, total, 2048);
    let mut out = vec![0.0f32; inp.len()];
    process(&apo, &inp, &mut out, 2048, BUFFER_VALID);
    assert!(out
        .iter()
        .all(|v| v.is_finite() && v.abs() <= 0.891251 + 1e-5));

    // 解锁后处理：输出静音且不再推进回执。
    let cfg: IAudioProcessingObjectConfiguration = apo.cast().unwrap();
    unsafe { cfg.UnlockForProcess().unwrap() };
    assert_eq!(receipt(&apo), None);
    let inp = sine_interleaved(rate, 2, 1000.0, 0.1, total, 256);
    let mut out = vec![7.0f32; inp.len()];
    let outp = process(&apo, &inp, &mut out, 256, BUFFER_VALID);
    assert_eq!(outp.u32BufferFlags, BUFFER_SILENT);
    assert!(out.iter().all(|v| *v == 0.0));
    assert_eq!(receipt(&apo), None);
}

#[test]
fn mono_rate_reset_and_stale_versions() {
    let apo = initialized_apo();
    let rate = 96_000u32;
    lock_ok(&apo, FormatInfo { rate, channels: 1 }, 1024);
    let mut input = vec![0.0f32; 512];
    for (i, v) in input.iter_mut().enumerate() {
        *v = (i as f32 - 256.0) / 4096.0;
    }
    let mut output = vec![0.0f32; 512];
    process(&apo, &input, &mut output, 512, BUFFER_VALID);
    for (a, b) in input.iter().zip(&output) {
        assert_eq!(a.to_bits(), b.to_bits());
    }
    assert_eq!(set_control(&apo, 1, MODE_PEAK_EQ, 6.0, 5000), S_OK);
    let (mut tail_in, mut tail_out) = (Vec::new(), Vec::new());
    for block in 0..10 {
        let inp = sine_interleaved(rate, 1, 1000.0, 0.1, 512 + block * 512, 512);
        let mut out = vec![0.0f32; 512];
        process(&apo, &inp, &mut out, 512, BUFFER_VALID);
        if block >= 5 {
            tail_in.extend_from_slice(&inp);
            tail_out.extend_from_slice(&out);
        }
    }
    let ratio = rms(&tail_out) / rms(&tail_in);
    assert!(ratio > 1.7 && ratio < 2.3, "96k mono ratio {ratio}");

    // Reset 保留当前目标模式（EQ 状态清空但仍生效）。
    unsafe { apo.Reset().unwrap() };
    let inp = sine_interleaved(rate, 1, 1000.0, 0.1, 0, 1024);
    let mut out = vec![0.0f32; 1024];
    process(&apo, &inp, &mut out, 1024, BUFFER_VALID);
    assert!(out.iter().all(|v| v.is_finite()));
    // 静音后 Reset 仍保持静音。
    assert_eq!(set_control(&apo, 2, MODE_MUTE, 0.0, 1000), S_OK);
    let mut out = vec![1.0f32; 256];
    process(&apo, &inp[..256], &mut out, 256, BUFFER_VALID);
    assert!(out.iter().all(|v| *v == 0.0));
    unsafe { apo.Reset().unwrap() };
    let mut out = vec![1.0f32; 256];
    process(&apo, &inp[..256], &mut out, 256, BUFFER_VALID);
    assert!(out.iter().all(|v| *v == 0.0));
    // 单调版本校验：重复/零版本拒绝。
    assert_eq!(
        set_control(&apo, 2, MODE_PASSTHROUGH, 0.0, 1000),
        E_INVALIDARG
    );
    assert_eq!(
        set_control(&apo, 0, MODE_PASSTHROUGH, 0.0, 1000),
        E_INVALIDARG
    );
    let cfg: IAudioProcessingObjectConfiguration = apo.cast().unwrap();
    unsafe { cfg.UnlockForProcess().unwrap() };
}

#[test]
fn bad_arguments_and_class_factory() {
    let (mut v, mut m, mut f) = (0u32, 0u32, 0u64);
    assert_eq!(
        crate::AudioLensSetControl(ptr::null_mut(), 1, 0, 0.0, 100),
        E_POINTER
    );
    assert_eq!(
        crate::AudioLensGetReceipt(ptr::null_mut(), &mut v, &mut m, &mut f),
        E_POINTER
    );
    assert_eq!(
        crate::AudioLensGetReceipt(1usize as *mut _, &mut v, &mut m, &mut f),
        E_INVALIDARG
    );
    assert_eq!(
        crate::AudioLensSetControl(1usize as *mut _, 1, 0, 0.0, 100),
        E_INVALIDARG
    );
    let apo = initialized_apo();
    assert_eq!(
        crate::AudioLensGetReceipt(apo.as_raw(), ptr::null_mut(), &mut m, &mut f),
        E_POINTER
    );
    assert_eq!(
        crate::AudioLensSetControl(apo.as_raw(), 0, 0, 0.0, 100),
        E_INVALIDARG
    );
    assert_eq!(
        crate::AudioLensSetControl(apo.as_raw(), 1, 0, 0.0, 100),
        S_OK
    );

    let mut ppv: *mut core::ffi::c_void = ptr::null_mut();
    let iid = IClassFactory::IID;
    assert_eq!(
        crate::DllGetClassObject(ptr::null(), &iid, &mut ppv),
        E_POINTER
    );
    let wrong = GUID::from_u128(0xdeadbeef);
    assert_eq!(
        crate::DllGetClassObject(&wrong, &iid, &mut ppv),
        CLASS_E_CLASSNOTAVAILABLE
    );
    assert_eq!(
        crate::DllGetClassObject(&CLSID_AUDIOLENS, &iid, &mut ppv),
        S_OK
    );
    assert!(!ppv.is_null());
    let factory: IClassFactory = unsafe { IClassFactory::from_raw(ppv) };
    let unk: windows::core::IUnknown = apo.cast().unwrap();
    let agg =
        unsafe { factory.CreateInstance::<&windows::core::IUnknown, IAudioProcessingObject>(&unk) };
    assert_eq!(agg.unwrap_err().code(), CLASS_E_NOAGGREGATION);
    let created = unsafe {
        factory.CreateInstance::<Option<&windows::core::IUnknown>, IAudioProcessingObject>(None)
    };
    assert!(created.is_ok());
}
