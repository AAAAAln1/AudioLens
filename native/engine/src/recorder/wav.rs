use super::{damaged, fs, invalid, io, Digest, File, Path, Segment, Sha256, Write};
use std::io::Read;

pub(super) fn limit(rate: u32) -> u32 {
    (60 * rate).min((256 * 1024 * 1024 - 44) / 8)
}

fn header(rate: u32, frames: u32) -> io::Result<[u8; 44]> {
    if frames == 0 || frames > limit(rate) {
        return Err(invalid());
    }
    let mut h = [0; 44];
    let size = frames * 8;
    h[..4].copy_from_slice(b"RIFF");
    h[4..8].copy_from_slice(&(36 + size).to_le_bytes());
    h[8..16].copy_from_slice(b"WAVEfmt ");
    h[16..20].copy_from_slice(&16u32.to_le_bytes());
    h[20..22].copy_from_slice(&3u16.to_le_bytes());
    h[22..24].copy_from_slice(&2u16.to_le_bytes());
    h[24..28].copy_from_slice(&rate.to_le_bytes());
    h[28..32].copy_from_slice(&(rate * 8).to_le_bytes());
    h[32..34].copy_from_slice(&8u16.to_le_bytes());
    h[34..36].copy_from_slice(&32u16.to_le_bytes());
    h[36..40].copy_from_slice(b"data");
    h[40..].copy_from_slice(&size.to_le_bytes());
    Ok(h)
}

struct Sink(File, Sha256);

impl Write for Sink {
    fn write(&mut self, bytes: &[u8]) -> io::Result<usize> {
        let n = self.0.write(bytes)?;
        self.1.update(&bytes[..n]);
        Ok(n)
    }

    fn flush(&mut self) -> io::Result<()> {
        self.0.flush()
    }
}

/// 散列覆盖整个 WAV。临时文件同步后再从磁盘复算，封段只流式复制 PCM。
pub(super) fn write(
    path: &Path,
    rate: u32,
    n: u32,
    fill: impl FnOnce(&mut dyn Write) -> io::Result<()>,
) -> io::Result<String> {
    let tmp = path.with_extension("writing");
    let mut out = Sink(File::create_new(&tmp)?, Sha256::new());
    out.write_all(&header(rate, n)?)?;
    fill(&mut out)?;
    out.0.sync_all()?;
    drop(out.0);
    let mut segment = Segment::new(0, 0, 0, n);
    segment.sha256 = format!("{:x}", out.1.finalize());
    check(&tmp, rate, &segment, &mut io::sink())?;
    fs::rename(tmp, path)?;
    Ok(segment.sha256)
}

pub(super) fn check(
    path: &Path,
    rate: u32,
    segment: &Segment,
    dest: &mut dyn Write,
) -> io::Result<()> {
    let mut file = File::open(path)?;
    let mut h = [0; 44];
    file.read_exact(&mut h)?;
    if h != header(rate, segment.n)? || file.metadata()?.len() != u64::from(segment.bytes) {
        return Err(damaged());
    }
    let mut digest = Sha256::new();
    digest.update(h);
    let mut buf = [0u8; 65536];
    let mut left = segment.n as usize * 8;
    while left > 0 {
        let count = left.min(buf.len());
        file.read_exact(&mut buf[..count])?;
        digest.update(&buf[..count]);
        dest.write_all(&buf[..count])?;
        left -= count;
    }
    if format!("{:x}", digest.finalize()) != segment.sha256 {
        return Err(damaged());
    }
    Ok(())
}
