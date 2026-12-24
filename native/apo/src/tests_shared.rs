//! crate 内单测：控制槽、跨进程共享块（含解除紧急静音、锁定代次/单调帧）与头文件布局。
use crate::control::{
    host_publish_desired, host_read_actual, read_desired, write_actual, ActualSnapshot,
    LocalControl, Receipt, ReceiptSlot, SharedBlock, AL_APO_CTRL_FLAG_CLEAR_EMERGENCY_MUTE,
    AL_APO_SHM_ENV, AL_APO_SHM_LAYOUT_VERSION, AL_APO_SHM_MAGIC, AL_APO_SHM_NAME, AL_APO_SHM_SIZE,
};
use crate::format::FormatInfo;
use crate::ids::*;
use crate::test_util::*;
use std::mem::offset_of;
use std::sync::atomic::Ordering;
use windows::core::{ComObject, Interface};
use windows::Win32::Media::Audio::Apo::*;

fn marker_block() -> Box<SharedBlock> {
    let block = Box::new(SharedBlock::zeroed());
    block.magic.store(AL_APO_SHM_MAGIC, Ordering::Relaxed);
    block
        .layout_version
        .store(AL_APO_SHM_LAYOUT_VERSION, Ordering::Relaxed);
    block
}

#[test]
fn local_control_is_validated_and_rejects_keep_state() {
    let c = LocalControl::new();
    assert!(c.read().is_none());
    for (v, m, g, l) in [
        (0, 1, 0.0, 100),
        (1, 3, 0.0, 100),
        (1, 1, f32::NAN, 100),
        (1, 1, 12.01, 100),
        (1, 1, -12.01, 100),
        (1, 1, 0.0, 0),
        (1, 1, 0.0, 5001),
    ] {
        assert_eq!(
            c.publish(v, m, g, l, 0),
            Err(E_INVALIDARG),
            "{:?}",
            (v, m, g, l)
        );
    }
    assert!(c.read().is_none());
    assert_eq!(c.publish(1, 1, 6.0, 500, 0), Ok(()));
    let cmd = c.read().unwrap();
    assert_eq!(
        (cmd.version, cmd.mode, cmd.gain_db, cmd.lease_ms),
        (1, 1, 6.0, 500)
    );
    // 无效写入不改变已发布命令。
    assert_eq!(c.publish(2, 1, 20.0, 500, 0), Err(E_INVALIDARG));
    assert_eq!(c.read().unwrap(), cmd);
    assert_eq!(c.publish(1, 0, 0.0, 100, 0), Err(E_INVALIDARG));
    assert_eq!(c.publish(5, 1, 0.0, 100, 5), Err(E_INVALIDARG));
    assert_eq!(c.read().unwrap(), cmd);
    assert_eq!(c.publish(6, 0, -12.0, 1, 5), Ok(()));
    assert_eq!(c.read().unwrap().version, 6);

    let r = ReceiptSlot::new();
    assert!(r.read().is_none());
    r.publish(3, 1, 1234);
    assert_eq!(
        r.read(),
        Some(Receipt {
            version: 3,
            mode: 1,
            frame: 1234
        })
    );
    r.clear();
    assert!(r.read().is_none());
}

#[test]
fn shared_block_roundtrip_and_layout() {
    let mut block = marker_block();
    host_publish_desired(
        &block,
        77,
        9,
        1,
        6000,
        250,
        AL_APO_CTRL_FLAG_CLEAR_EMERGENCY_MUTE,
    );
    let snap = read_desired(&*block).unwrap();
    assert_eq!(
        (
            snap.session,
            snap.version,
            snap.mode,
            snap.gain_millidb,
            snap.lease_ms,
            snap.flags
        ),
        (77, 9, 1, 6000, 250, AL_APO_CTRL_FLAG_CLEAR_EMERGENCY_MUTE)
    );
    assert_eq!(snap.seq & 1, 0);
    let actual = ActualSnapshot {
        ack_desired_seq: snap.seq,
        version: 9,
        mode: 1,
        flags: ACTUAL_FLAG_LEASE_ACTIVE,
        frame: 480,
        processed: 1440,
        generation: 1,
        lock_generation: 3,
        deadline_qpc: 10,
        pid: 42,
        sample_rate: 48_000,
        channels: 2,
    };
    write_actual(&mut *block, &actual, 12345);
    assert_eq!(host_read_actual(&*block), Some(actual));
    block.magic.store(0, Ordering::Relaxed);
    assert!(read_desired(&*block).is_none());
    assert!(host_read_actual(ptr_null()).is_none());
}

fn ptr_null() -> *const SharedBlock {
    std::ptr::null()
}

#[test]
fn shared_control_mute_latch_clear_and_monotonic_frames() {
    let mut block = marker_block();
    let apo = initialized_apo();
    let com = ComObject::<crate::apo::AudioLensApo>::cast_from(&apo).unwrap();
    let inner = &com.get().inner;
    inner
        .shared
        .attach_for_test(&mut *block as *mut SharedBlock);
    assert!(inner.shared.is_attached());
    lock_ok(
        &apo,
        FormatInfo {
            rate: 48_000,
            channels: 2,
        },
        2048,
    );
    let rate = 48_000u32;
    let mut total = 0usize;

    // 共享会话 1：v1 峰值 EQ +6 dB。
    host_publish_desired(&block, 1, 1, MODE_PEAK_EQ, 6000, 5000, 0);
    let (mut tail_in, mut tail_out) = (Vec::new(), Vec::new());
    for block_idx in 0..5 {
        let inp = sine_interleaved(rate, 2, 1000.0, 0.1, total, 480);
        let mut out = vec![0.0f32; inp.len()];
        process(&apo, &inp, &mut out, 480, BUFFER_VALID);
        if block_idx >= 3 {
            tail_in.extend_from_slice(&inp);
            tail_out.extend_from_slice(&out);
        }
        total += 480;
    }
    let ratio = rms(&tail_out) / rms(&tail_in);
    assert!(ratio > 1.7 && ratio < 2.3, "shared EQ ratio {ratio}");
    assert_eq!(receipt(&apo), Some((1, MODE_PEAK_EQ, 0)));
    let a = host_read_actual(&*block).unwrap();
    assert_eq!(
        (a.version, a.mode, a.frame, a.processed, a.lock_generation),
        (1, 1, 0, total as u64, 1)
    );
    assert_ne!(a.ack_desired_seq, 0);
    assert_ne!(a.flags & ACTUAL_FLAG_LEASE_ACTIVE, 0);
    assert_eq!(
        a.flags & ACTUAL_FLAG_SHARED_ATTACHED,
        ACTUAL_FLAG_SHARED_ATTACHED
    );

    // 共享 v2 紧急静音：锁存；普通共享模式 0/1 无法解除。
    host_publish_desired(&block, 1, 2, MODE_MUTE, 0, 200, 0);
    let mute_frame = total as u64;
    let inp = sine_interleaved(rate, 2, 1000.0, 0.2, total, 480);
    let mut out = vec![1.0f32; inp.len()];
    process(&apo, &inp, &mut out, 480, BUFFER_VALID);
    assert!(out.iter().all(|v| *v == 0.0));
    total += 480;
    assert_eq!(receipt(&apo), Some((2, MODE_MUTE, mute_frame)));
    let a = host_read_actual(&*block).unwrap();
    assert_ne!(a.flags & ACTUAL_FLAG_EMERGENCY_LATCHED, 0);
    assert_eq!(
        (a.version, a.mode, a.processed),
        (2, MODE_MUTE, total as u64)
    );

    for (version, mode, gain, lease) in [
        (3u32, MODE_PASSTHROUGH, 0i32, 100u32),
        (4, MODE_PEAK_EQ, 6000, 100),
    ] {
        host_publish_desired(&block, 1, version, mode, gain, lease, 0);
        let frame = total as u64;
        let inp = sine_interleaved(rate, 2, 1000.0, 0.2, total, 480);
        let mut out = vec![1.0f32; inp.len()];
        process(&apo, &inp, &mut out, 480, BUFFER_VALID);
        assert!(
            out.iter().all(|v| *v == 0.0),
            "shared mode {mode} must not clear mute"
        );
        total += 480;
        assert_eq!(receipt(&apo), Some((version, MODE_MUTE, frame)));
        let a = host_read_actual(&*block).unwrap();
        assert_eq!((a.version, a.mode), (version, MODE_MUTE));
        assert_ne!(a.flags & ACTUAL_FLAG_EMERGENCY_LATCHED, 0);
    }

    // 共享 v5 显式携带 AL_APO_CTRL_FLAG_CLEAR_EMERGENCY_MUTE：解除并淡入直通。
    host_publish_desired(
        &block,
        1,
        5,
        MODE_PASSTHROUGH,
        0,
        1000,
        AL_APO_CTRL_FLAG_CLEAR_EMERGENCY_MUTE,
    );
    let clear_frame = total as u64;
    let mut released = false;
    for block_idx in 0..4 {
        let inp = sine_interleaved(rate, 2, 1000.0, 0.2, total, 480);
        let mut out = vec![1.0f32; inp.len()];
        process(&apo, &inp, &mut out, 480, BUFFER_VALID);
        assert!(out.iter().all(|v| v.is_finite() && v.abs() <= 0.2001));
        if block_idx == 0 {
            assert!(
                out.iter().any(|v| v.abs() > 0.0),
                "shared clear must unmute"
            );
        }
        if block_idx >= 2 {
            assert!(
                inp.iter()
                    .zip(&out)
                    .all(|(a, b)| a.to_bits() == b.to_bits()),
                "20 ms fade-in must complete after unmute"
            );
            released = true;
        }
        total += 480;
    }
    assert!(released);
    assert_eq!(receipt(&apo), Some((5, MODE_PASSTHROUGH, clear_frame)));
    let a = host_read_actual(&*block).unwrap();
    assert_eq!((a.version, a.mode), (5, MODE_PASSTHROUGH));
    assert_eq!(a.flags & ACTUAL_FLAG_EMERGENCY_LATCHED, 0);

    // 共享 v6 携带清除标志切回 EQ：生效。
    host_publish_desired(
        &block,
        1,
        6,
        MODE_PEAK_EQ,
        6000,
        5000,
        AL_APO_CTRL_FLAG_CLEAR_EMERGENCY_MUTE,
    );
    let clear_eq_frame = total as u64;
    let (mut tail_in, mut tail_out) = (Vec::new(), Vec::new());
    for block_idx in 0..5 {
        let inp = sine_interleaved(rate, 2, 1000.0, 0.1, total, 480);
        let mut out = vec![0.0f32; inp.len()];
        process(&apo, &inp, &mut out, 480, BUFFER_VALID);
        if block_idx >= 3 {
            tail_in.extend_from_slice(&inp);
            tail_out.extend_from_slice(&out);
        }
        total += 480;
    }
    assert!(rms(&tail_out) / rms(&tail_in) > 1.7);
    assert_eq!(receipt(&apo), Some((6, MODE_PEAK_EQ, clear_eq_frame)));

    // 未知标志：标记故障、不应用、音频与回执保持。
    host_publish_desired(&block, 1, 7, MODE_PASSTHROUGH, 0, 1000, 0x8000);
    let inp = sine_interleaved(rate, 2, 1000.0, 0.1, total, 480);
    let mut out = vec![0.0f32; inp.len()];
    process(&apo, &inp, &mut out, 480, BUFFER_VALID);
    assert!(
        rms(&out) / rms(&inp) > 1.7,
        "invalid flags must not alter audio"
    );
    total += 480;
    assert_eq!(receipt(&apo), Some((6, MODE_PEAK_EQ, clear_eq_frame)));
    let a = host_read_actual(&*block).unwrap();
    assert_ne!(a.flags & ACTUAL_FLAG_FAULT, 0);
    assert_eq!((a.version, a.mode), (6, MODE_PEAK_EQ));
    let processed_before_unlock = a.processed;

    // 重新锁定：锁定代次递增、processed 跨锁定单调，回执帧按锁定内计数。
    let cfg: IAudioProcessingObjectConfiguration = apo.cast().unwrap();
    unsafe { cfg.UnlockForProcess().unwrap() };
    assert_eq!(receipt(&apo), None);
    lock_ok(&apo, FormatInfo { rate, channels: 2 }, 2048);
    assert_eq!(
        receipt(&apo),
        Some((6, MODE_PEAK_EQ, 0)),
        "carried control restarts at lock frame 0"
    );
    let inp = sine_interleaved(rate, 2, 1000.0, 0.1, total, 480);
    let mut out = vec![0.0f32; inp.len()];
    process(&apo, &inp, &mut out, 480, BUFFER_VALID);
    total += 480;
    let a = host_read_actual(&*block).unwrap();
    assert_eq!(a.lock_generation, 2);
    assert_eq!(
        a.processed,
        processed_before_unlock + 480,
        "processed must be monotonic"
    );
    assert_eq!(a.frame, 0);
    // 同进程新控制 v7：回执帧相对本次锁定，processed 继续单调。
    assert_eq!(set_control(&apo, 7, MODE_PASSTHROUGH, 0.0, 1000), S_OK);
    let inp = sine_interleaved(rate, 2, 1000.0, 0.1, total, 480);
    let mut out = vec![0.0f32; inp.len()];
    process(&apo, &inp, &mut out, 480, BUFFER_VALID);
    assert_eq!(receipt(&apo), Some((7, MODE_PASSTHROUGH, 480)));
    let a = host_read_actual(&*block).unwrap();
    assert_eq!((a.version, a.mode, a.frame), (7, MODE_PASSTHROUGH, 480));
    assert_eq!(a.processed, processed_before_unlock + 960);
    assert_eq!(a.lock_generation, 2);
    inner.shared.detach_for_test();
}

#[test]
fn control_header_layout_matches_rust_shared_block() {
    let header = include_str!("../control.h");
    let offsets = [
        ("magic", offset_of!(SharedBlock, magic)),
        ("layout_version", offset_of!(SharedBlock, layout_version)),
        ("session", offset_of!(SharedBlock, session)),
        ("desired_seq", offset_of!(SharedBlock, desired_seq)),
        ("desired_version", offset_of!(SharedBlock, desired_version)),
        ("desired_mode", offset_of!(SharedBlock, desired_mode)),
        (
            "desired_gain_millidb",
            offset_of!(SharedBlock, desired_gain_millidb),
        ),
        ("lease_ms", offset_of!(SharedBlock, lease_ms)),
        ("desired_flags", offset_of!(SharedBlock, desired_flags)),
        (
            "desired_reserved",
            offset_of!(SharedBlock, desired_reserved),
        ),
        ("actual_seq", offset_of!(SharedBlock, actual_seq)),
        ("ack_desired_seq", offset_of!(SharedBlock, ack_desired_seq)),
        ("actual_version", offset_of!(SharedBlock, actual_version)),
        ("actual_mode", offset_of!(SharedBlock, actual_mode)),
        ("actual_frame", offset_of!(SharedBlock, actual_frame)),
        (
            "actual_processed",
            offset_of!(SharedBlock, actual_processed),
        ),
        (
            "actual_generation",
            offset_of!(SharedBlock, actual_generation),
        ),
        (
            "actual_deadline_qpc",
            offset_of!(SharedBlock, actual_deadline_qpc),
        ),
        ("actual_qpc", offset_of!(SharedBlock, actual_qpc)),
        ("actual_flags", offset_of!(SharedBlock, actual_flags)),
        ("component_pid", offset_of!(SharedBlock, component_pid)),
        ("sample_rate", offset_of!(SharedBlock, sample_rate)),
        ("channels", offset_of!(SharedBlock, channels)),
        (
            "actual_lock_generation",
            offset_of!(SharedBlock, actual_lock_generation),
        ),
        ("reserved2", offset_of!(SharedBlock, reserved2)),
    ];
    let size = std::mem::size_of::<SharedBlock>();
    assert_eq!(size, AL_APO_SHM_SIZE);
    assert_eq!(offset_of!(SharedBlock, actual_lock_generation), 120);
    assert_eq!(offset_of!(SharedBlock, reserved2), 124);
    for (name, off) in offsets {
        let needle = format!("offsetof(AudioLensApoControlBlock, {name}) == {off},");
        assert!(
            header.contains(&needle),
            "control.h 缺少或偏移不一致: {needle}"
        );
    }
    assert!(header.contains(&format!(
        "#define AL_APO_SHM_MAGIC 0x{:08X}u",
        AL_APO_SHM_MAGIC
    )));
    assert!(header.contains(&format!(
        "#define AL_APO_SHM_LAYOUT_VERSION {}u",
        AL_APO_SHM_LAYOUT_VERSION
    )));
    assert!(header.contains(&format!("#define AL_APO_SHM_SIZE {}u", AL_APO_SHM_SIZE)));
    assert!(header.contains("sizeof(AudioLensApoControlBlock) == AL_APO_SHM_SIZE"));
    assert!(header.contains("AL_APO_SHM_NAME L\"Local\\\\AudioLens.ApoControl.v1\""));
    assert!(header.contains("#define AL_APO_SHM_ENV \"AUDIOLENS_APO_CONTROL_SHM\""));
    assert_eq!(AL_APO_SHM_NAME, "Local\\AudioLens.ApoControl.v1");
    assert_eq!(AL_APO_SHM_ENV, "AUDIOLENS_APO_CONTROL_SHM");
    assert!(header.contains(&format!(
        "#define AL_APO_CTRL_FLAG_CLEAR_EMERGENCY_MUTE {}u",
        AL_APO_CTRL_FLAG_CLEAR_EMERGENCY_MUTE
    )));
    assert!(header.contains("HRESULT WINAPI AudioLensSetControl(IAudioProcessingObject *apo"));
    assert!(header.contains("HRESULT WINAPI AudioLensGetReceipt(IAudioProcessingObject *apo"));
}
