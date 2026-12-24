use super::*;

fn fixture(name: &str) -> std::path::PathBuf {
    Path::new(env!("CARGO_MANIFEST_DIR"))
        .join("../..")
        .join(name)
}

#[test]
fn actual_frames() {
    for name in [
        "tests/fixtures/input/classroom.wav",
        "public/samples/audiolens-promo.mp4",
    ] {
        for rate in [48000, 44100, 96000] {
            let path = fixture(name);
            let mut d =
                Decoder::open(&path, rate).unwrap_or_else(|e| panic!("{name} {rate} {e:?}"));
            let native = unsafe { d.stream.reader.GetNativeMediaType(AUDIO, 0).unwrap() };
            unsafe {
                assert_eq!(
                    native.GetUINT32(&MF_MT_AUDIO_SAMPLES_PER_SECOND).unwrap(),
                    48000
                );
                assert_eq!(native.GetUINT32(&MF_MT_AUDIO_NUM_CHANNELS).unwrap(), 2);
                if name.ends_with("mp4") {
                    assert_eq!(native.GetGUID(&MF_MT_SUBTYPE).unwrap(), MFAudioFormat_AAC);
                }
            }
            assert_eq!(d.read(&mut []), Err(Fault::InvalidParam));
            let mut count = 0;
            let mut peak = [0f32; 2];
            loop {
                let mut buf = [[f32::NAN; 2]; 997];
                let n = d.read(&mut buf).unwrap();
                assert!(buf[n..].iter().flatten().all(|x| x.is_nan()));
                if n == 0 {
                    break;
                }
                for pair in &buf[..n] {
                    for i in 0..2 {
                        peak[i] = peak[i].max(pair[i].abs());
                    }
                }
                count += n as u64;
            }
            println!("{name} {rate} Hz: frames={count}, peak={peak:?}");
            assert!(peak.iter().all(|p| *p > 0.001));
            assert_eq!(count, d.duration());
            assert_eq!(d.read(&mut [[1.; 2]]), Ok(0));
            if name.ends_with("wav") {
                assert!(count.abs_diff(rate as u64) < 128);
            } else {
                assert!((151 * rate as u64..153 * rate as u64).contains(&count));
            }
        }
    }
}

#[test]
fn wav_matches_pcm_and_early_eof_fails() {
    use std::io::{Read, Seek};
    let path = fixture("tests/fixtures/input/classroom.wav");
    let mut pcm = std::io::BufReader::new(std::fs::File::open(&path).unwrap());
    pcm.seek(std::io::SeekFrom::Start(44)).unwrap();
    let mut d = Decoder::open(&path, 48000).unwrap();
    assert_eq!(d.duration(), 48000);
    for _ in 0..48000 {
        let mut pair = [[0.; 2]];
        assert_eq!(d.read(&mut pair), Ok(1));
        for x in pair[0] {
            let mut bytes = [0; 2];
            pcm.read_exact(&mut bytes).unwrap();
            assert!((x - i16::from_le_bytes(bytes) as f32 / 32768.).abs() < 1e-6);
        }
    }
    // 模拟第二遍解码提前结束，不能补齐或伪报成功。
    d.total += 1;
    let mut dst = [[1.; 2]];
    assert_eq!(d.read(&mut dst), Err(Fault::IncompleteSession));
    assert_eq!(dst, [[1.; 2]]);
}

// 仅测试使用系统编码器生成短单声道信号，不依赖外部编解码工具。
unsafe fn encode(path: &Path, subtype: windows::core::GUID) -> WinResult<()> {
    use std::os::windows::ffi::OsStrExt;
    let name: Vec<_> = path.as_os_str().encode_wide().chain([0]).collect();
    let writer = MFCreateSinkWriterFromURL(PCWSTR(name.as_ptr()), None, None)?;
    use windows::core::Interface;
    let types =
        MFTranscodeGetAudioOutputAvailableTypes(&subtype, MFT_ENUM_FLAG_ALL.0 as u32, None)?;
    let mut output = None;
    for i in 0..types.GetElementCount()? {
        let t: IMFMediaType = types.GetElement(i)?.cast()?;
        if t.GetUINT32(&MF_MT_AUDIO_NUM_CHANNELS)? == 1
            && t.GetUINT32(&MF_MT_AUDIO_SAMPLES_PER_SECOND)? == 48000
            && t.GetUINT32(&MF_MT_AUDIO_AVG_BYTES_PER_SECOND)? >= 8000
        {
            output = Some(t);
            break;
        }
    }
    let index = writer.AddStream(&output.expect("系统未列出 48 kHz 单声道编码格式"))?;
    let pcm = MFCreateMediaType()?;
    pcm.SetGUID(&MF_MT_MAJOR_TYPE, &MFMediaType_Audio)?;
    pcm.SetGUID(&MF_MT_SUBTYPE, &MFAudioFormat_PCM)?;
    pcm.SetUINT32(&MF_MT_AUDIO_NUM_CHANNELS, 1)?;
    pcm.SetUINT32(&MF_MT_AUDIO_SAMPLES_PER_SECOND, 48000)?;
    pcm.SetUINT32(&MF_MT_AUDIO_BITS_PER_SAMPLE, 16)?;
    pcm.SetUINT32(&MF_MT_AUDIO_AVG_BYTES_PER_SECOND, 96000)?;
    pcm.SetUINT32(&MF_MT_AUDIO_BLOCK_ALIGNMENT, 2)?;
    writer.SetInputMediaType(index, &pcm, None)?;
    writer.BeginWriting()?;
    for block in 0..25 {
        let buf = MFCreateMemoryBuffer(960)?;
        let mut ptr = std::ptr::null_mut();
        buf.Lock(&mut ptr, None, None)?;
        for i in 0..480 {
            let x = (i as f32 * std::f32::consts::TAU / 48.).sin() * 16000.;
            ptr.add(i * 2).cast::<i16>().write_unaligned(x as i16);
        }
        buf.Unlock()?;
        buf.SetCurrentLength(960)?;
        let sample = MFCreateSample()?;
        sample.AddBuffer(&buf)?;
        sample.SetSampleTime(block * 100000)?;
        sample.SetSampleDuration(100000)?;
        writer.WriteSample(index, &sample)?;
    }
    writer.Finalize()
}

// 独立请求整数 PCM，直接累计 MF 样本字节数，避免以编码前帧数估计压缩文件的尾部。
unsafe fn reference_pcm_frames(file: &local::Local) -> WinResult<u64> {
    let bytes = MFCreateFile(
        MF_ACCESSMODE_READ,
        MF_OPENMODE_FAIL_IF_NOT_EXIST,
        MF_FILEFLAGS_NONE,
        PCWSTR(file.name.as_ptr()),
    )?;
    let reader = MFCreateSourceReaderFromByteStream(&bytes, None)?;
    let ty = MFCreateMediaType()?;
    ty.SetGUID(&MF_MT_MAJOR_TYPE, &MFMediaType_Audio)?;
    ty.SetGUID(&MF_MT_SUBTYPE, &MFAudioFormat_PCM)?;
    reader.SetCurrentMediaType(AUDIO, None, &ty)?;
    let format = reader.GetCurrentMediaType(AUDIO)?;
    assert_eq!(format.GetUINT32(&MF_MT_AUDIO_SAMPLES_PER_SECOND)?, 48000);
    let stride = format.GetUINT32(&MF_MT_AUDIO_BLOCK_ALIGNMENT)?;
    let mut frames = 0;
    for _ in 0..1024 {
        let mut flags = 0;
        let mut sample = None;
        reader.ReadSample(AUDIO, 0, None, Some(&mut flags), None, Some(&mut sample))?;
        assert_eq!(flags & MF_SOURCE_READERF_ERROR.0 as u32, 0);
        if let Some(sample) = sample {
            frames += (sample.GetTotalLength()? / stride) as u64;
        }
        if flags & MF_SOURCE_READERF_ENDOFSTREAM.0 as u32 != 0 {
            return Ok(frames);
        }
    }
    panic!("短音频未正常终止")
}

#[test]
fn compressed_mono() {
    struct Temp(std::path::PathBuf);
    impl Drop for Temp {
        fn drop(&mut self) {
            let _ = std::fs::remove_file(&self.0);
        }
    }
    let _runtime = Runtime::start().unwrap();
    for (ext, codec) in [("m4a", MFAudioFormat_AAC), ("mp3", MFAudioFormat_MP3)] {
        let path = std::env::temp_dir().join(format!("audiolens-mf-{}.{ext}", std::process::id()));
        std::fs::File::create_new(&path).unwrap();
        let file = Temp(path);
        unsafe { encode(&file.0, codec) }.unwrap();
        let mut d = Decoder::open(&file.0, 48000).unwrap();
        assert_eq!(d.stream.channels, 1);
        let mut frames = 0;
        let mut peak = 0f32;
        let mut buf = [[0.; 2]; 257];
        loop {
            let n = d.read(&mut buf).unwrap();
            if n == 0 {
                break;
            }
            for &[l, r] in &buf[..n] {
                assert_eq!(l, r);
                peak = peak.max(l.abs());
            }
            frames += n as u64;
        }
        let reference = unsafe { reference_pcm_frames(&d._file) }.unwrap();
        println!("{ext} mono 48000 Hz: frames={frames}, PCM={reference}, peak={peak}");
        assert_eq!(frames, d.duration());
        assert_eq!(frames, reference);
        assert!(peak > 0.1);
    }
}

#[test]
fn cancellation_before_open_and_between_blocks() {
    let path = fixture("tests/fixtures/input/classroom.wav");
    let stop = AtomicBool::new(true);
    assert!(matches!(
        Decoder::open_cancellable(&path, 48000, &stop),
        Err(Fault::IncompleteSession)
    ));
    stop.store(false, Ordering::Release);
    let file = local::Local::open(&path).unwrap();
    let _runtime = Runtime::start().unwrap();
    let mut probe = Stream::open(&file, 48000).unwrap();
    assert!(probe.next(Some(&stop)).unwrap());
    stop.store(true, Ordering::Release);
    assert_eq!(probe.next(Some(&stop)), Err(Fault::IncompleteSession));
}

#[test]
fn rewind_after_short_read_and_eof() {
    let path = fixture("tests/fixtures/input/classroom.wav");
    let mut d = Decoder::open(&path, 44100).unwrap();
    let duration = d.duration();
    let mut first = [[0.; 2]; 71];
    let n = d.read(&mut first).unwrap();
    for _ in 0..2 {
        d.rewind().unwrap();
        let mut block = [[0.; 2]; 71];
        assert_eq!(d.read(&mut block), Ok(n));
        assert_eq!(first, block);
        let mut count = n as u64;
        loop {
            let got = d.read(&mut block).unwrap();
            if got == 0 {
                break;
            }
            count += got as u64;
        }
        assert_eq!(count, duration);
        assert_eq!(d.duration(), duration);
    }
}

#[test]
fn local_only() {
    for p in [
        "https://host/a.wav",
        "file:///C:/a.wav",
        r"\\host\a.wav",
        r"\\?\C:\a.wav",
        r"C:\a.mp3:b.wav",
        "a.m3u8",
        "NUL.wav",
        "C:relative.wav",
    ] {
        assert!(local::Local::open(Path::new(p)).is_err());
    }
    assert!(matches!(
        Decoder::open(Path::new("x.wav"), 32000),
        Err(Fault::InvalidParam)
    ));
}

#[test]
fn mono_center_and_invalid_pcm() {
    let mut out = Vec::new();
    unpack_frames(&1f32.to_le_bytes(), 1, &mut out).unwrap();
    assert_eq!(out, [[std::f32::consts::FRAC_1_SQRT_2; 2]]);
    assert!(unpack_frames(&[0; 7], 2, &mut out).is_err());
    assert!(unpack_frames(&f32::NAN.to_le_bytes(), 1, &mut out).is_err());
}
