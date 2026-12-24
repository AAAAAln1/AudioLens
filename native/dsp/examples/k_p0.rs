//! cargo run --manifest-path native/dsp/Cargo.toml --release --locked --example k_p0 -- 48000 1 var input.f32 output.f32
//! frames 只计源帧。对齐时跳过输出开头的 latencyFrames 帧，保留其余全部帧。
use audiolens_live::{Kernel, CAP};
use std::env;
use std::f32::consts::FRAC_1_SQRT_2;
use std::ffi::OsString;
use std::fs::File;
use std::io::{self, BufReader, BufWriter, ErrorKind, Read, Write};
use std::process::ExitCode;

const VARIABLE: &[usize] = &[1, 127, 240, 17, 480, 513];
const USAGE: &str =
    "用法: k_p0 <44100|48000|96000> <1|2> <64|128|256|512|1024|var> <input.f32> <output.f32>";

struct Config<'a> {
    rate: u32,
    channels: usize,
    layout: &'a str,
    blocks: &'static [usize],
}

fn invalid(message: &'static str) -> io::Error {
    io::Error::new(ErrorKind::InvalidInput, message)
}

impl<'a> Config<'a> {
    fn parse(rate: &str, channels: &str, layout: &'a str) -> io::Result<Self> {
        let rate = match rate {
            "44100" => 44100,
            "48000" => 48000,
            "96000" => 96000,
            _ => return Err(invalid(USAGE)),
        };
        let channels = match channels {
            "1" => 1,
            "2" => 2,
            _ => return Err(invalid(USAGE)),
        };
        let blocks: &'static [usize] = match layout {
            "64" => &[64],
            "128" => &[128],
            "256" => &[256],
            "512" => &[512],
            "1024" => &[1024],
            "var" => VARIABLE,
            _ => return Err(invalid(USAGE)),
        };
        Ok(Self {
            rate,
            channels,
            layout,
            blocks,
        })
    }

    fn frames(&self, bytes: u64) -> io::Result<u64> {
        let stride = (self.channels * 4) as u64;
        if bytes % stride != 0 {
            return Err(invalid("输入末尾有残缺帧，请检查声道数和 f32 文件长度"));
        }
        Ok(bytes / stride)
    }
}

fn process(kernel: &mut Kernel, n: usize) -> io::Result<()> {
    if !kernel.process(n) {
        return Err(io::Error::other("P0 拒绝处理音频块"));
    }
    Ok(())
}

// 原生接口未导出延迟。用独立实例测量两路安全输出，避免探针污染正式渲染。
fn latency(rate: u32) -> io::Result<usize> {
    let mut probe = Kernel::new(rate);
    probe.audio[0][0] = 0.125;
    probe.audio[1][0] = -0.125;
    process(&mut probe, CAP)?;
    let first = |plane: usize| probe.audio[plane].iter().position(|&x| x != 0.0);
    match (first(4), first(5)) {
        (Some(left), Some(right)) if left == right => Ok(left),
        _ => Err(io::Error::other("一个 CAP 块内未测到对齐的双声道冲激")),
    }
}

fn render(
    config: &Config<'_>,
    mut input: impl Read,
    mut output: impl Write,
    frames: u64,
    delay: usize,
) -> io::Result<u64> {
    let mut kernel = Kernel::new(config.rate);
    let mut bytes = [0u8; CAP * 8];
    let stride = config.channels * 4;
    let mut remaining = frames;
    let mut tail = delay;
    for &block in config.blocks.iter().cycle() {
        let n = if remaining > 0 {
            let n = remaining.min(block as u64) as usize;
            let raw = &mut bytes[..n * stride];
            input.read_exact(raw)?;
            for (i, frame) in raw.chunks_exact(stride).enumerate() {
                let left = f32::from_le_bytes(frame[..4].try_into().unwrap());
                // 非有限值也交给内核隔离和计数，单声道展开后计两路。
                let [l, r] = if config.channels == 1 {
                    [left * FRAC_1_SQRT_2; 2]
                } else {
                    [left, f32::from_le_bytes(frame[4..].try_into().unwrap())]
                };
                kernel.audio[0][i] = l;
                kernel.audio[1][i] = r;
            }
            remaining -= n as u64;
            n
        } else if tail > 0 {
            // 最后一个源块按实际帧数提交，另送静音排空前瞻环。
            let n = tail.min(block);
            kernel.audio[0][..n].fill(0.0);
            kernel.audio[1][..n].fill(0.0);
            tail -= n;
            n
        } else {
            break;
        };
        process(&mut kernel, n)?;
        let raw = &mut bytes[..n * 8];
        for (i, frame) in raw.chunks_exact_mut(8).enumerate() {
            let (l, r) = (kernel.audio[4][i], kernel.audio[5][i]);
            if !l.is_finite() || !r.is_finite() {
                return Err(io::Error::other("P0 安全输出包含非有限值"));
            }
            frame[..4].copy_from_slice(&l.to_le_bytes());
            frame[4..].copy_from_slice(&r.to_le_bytes());
        }
        output.write_all(raw)?;
    }
    if input.read(&mut [0])? != 0 {
        return Err(invalid("读取期间输入长度发生变化，请使用固定文件"));
    }
    output.flush()?;
    Ok(kernel.invalid)
}

fn run(args: &[OsString]) -> io::Result<()> {
    let [rate, channels, layout, src, dst] = args else {
        return Err(invalid(USAGE));
    };
    let config = Config::parse(
        rate.to_str().unwrap_or_default(),
        channels.to_str().unwrap_or_default(),
        layout.to_str().unwrap_or_default(),
    )?;
    let input = File::open(src)?;
    let metadata = input.metadata()?;
    if !metadata.is_file() {
        return Err(invalid("输入必须是普通文件"));
    }
    let frames = config.frames(metadata.len())?;
    let delay = latency(config.rate)?;
    let output = File::create_new(dst)?;
    let result = render(
        &config,
        BufReader::new(input),
        BufWriter::new(output),
        frames,
        delay,
    );
    let invalid_samples = result.inspect_err(|_| {
        // 仅在独占创建成功后清理本次失败的输出。
        if let Err(e) = std::fs::remove_file(dst) {
            eprintln!("无法清理不完整输出: {e}");
        }
    })?;
    writeln!(
        io::stdout().lock(),
        r#"{{"rate":{},"channels":{},"layout":"{}","frames":"{frames}","latencyFrames":{delay},"invalidSamples":{invalid_samples}}}"#,
        config.rate,
        config.channels,
        config.layout
    )
}

fn main() -> ExitCode {
    match run(&env::args_os().skip(1).collect::<Vec<_>>()) {
        Ok(()) => ExitCode::SUCCESS,
        Err(error) => {
            eprintln!("k_p0: {error}");
            ExitCode::from(match error.kind() {
                ErrorKind::InvalidInput | ErrorKind::NotFound | ErrorKind::UnexpectedEof => 2,
                ErrorKind::PermissionDenied => 3,
                ErrorKind::AlreadyExists => 4,
                _ => 1,
            })
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn pcm(samples: &[f32]) -> Vec<u8> {
        samples.iter().flat_map(|s| s.to_le_bytes()).collect()
    }

    #[test]
    fn rejects_bad_arguments_and_incomplete_frames() {
        assert!(run(&[]).is_err());
        assert!(Config::parse("32000", "1", "var").is_err());
        assert!(Config::parse("48000", "3", "var").is_err());
        assert!(Config::parse("48000", "1", "2048").is_err());
        let c = Config::parse("48000", "2", "64").unwrap();
        assert!(c.frames(12).is_err());
        assert_eq!(c.frames(1 << 40).unwrap(), 1 << 37);
        assert!(render(&c, &[0; 7][..], io::sink(), 1, 32).is_err());
        assert!(render(&c, &[0; 9][..], io::sink(), 1, 32).is_err());
        assert!(render(&c, &[0; 8][..], &mut [0; 7][..], 1, 32).is_err());
    }

    #[test]
    fn exact_layouts_and_dry_samples_including_tail() {
        for rate in ["44100", "48000", "96000"] {
            for channels in ["1", "2"] {
                for layout in ["64", "128", "256", "512", "1024", "var"] {
                    let c = Config::parse(rate, channels, layout).unwrap();
                    if layout == "var" {
                        assert_eq!(c.blocks, [1, 127, 240, 17, 480, 513]);
                    } else {
                        assert_eq!(c.blocks, [layout.parse::<usize>().unwrap()]);
                    }
                    let delay = latency(c.rate).unwrap();
                    assert_eq!(delay, 32);
                    let mut input = Vec::new();
                    let mut expected = vec![0u8; delay * 8];
                    for i in 1..=4097 {
                        let x = i as f32 / 65536.0;
                        if channels == "1" {
                            input.extend(x.to_le_bytes());
                            let y = x * (0.5_f64.sqrt() as f32);
                            expected.extend(pcm(&[y, y]));
                        } else {
                            let pair = pcm(&[x, -2.0 * x]);
                            input.extend(&pair);
                            expected.extend(pair);
                        }
                    }
                    let mut out = Vec::new();
                    assert_eq!(render(&c, &input[..], &mut out, 4097, delay).unwrap(), 0);
                    assert_eq!(out.len(), (4097 + delay) * 8);
                    assert!(out == expected, "{rate} {channels} {layout}");
                }
            }
        }
    }

    #[test]
    fn isolates_invalid_samples_across_blocks() {
        let c = Config::parse("48000", "2", "var").unwrap();
        let input = pcm(&[
            f32::NAN,
            0.125,
            f32::INFINITY,
            f32::NEG_INFINITY,
            1e12,
            -0.1,
            0.2,
            0.1,
        ]);
        let mut out = Vec::new();
        assert_eq!(render(&c, &input[..], &mut out, 4, 32).unwrap(), 4);
        assert_eq!(out[..256], [0; 256]);
        assert_eq!(out[256..], pcm(&[0., 0.125, 0., 0., 0., -0.1, 0.2, 0.1]));
        let mono = Config::parse("44100", "1", "64").unwrap();
        assert_eq!(render(&mono, &input[..4], io::sink(), 1, 32).unwrap(), 2);
    }

    #[test]
    fn empty_and_single_frame_use_real_safety_output() {
        let c = Config::parse("96000", "2", "var").unwrap();
        let mut out = Vec::new();
        render(&c, io::empty(), &mut out, 0, 32).unwrap();
        assert_eq!(out, vec![0; 256]);
        out.clear();
        render(&c, &pcm(&[1., -1.])[..], &mut out, 1, 32).unwrap();
        assert_eq!(out.len(), 264);
        let peak = f32::from_le_bytes(out[256..260].try_into().unwrap());
        assert!(peak > 0.0 && peak <= 0.892);
        assert_eq!(out[260..], (-peak).to_le_bytes());
    }
}
