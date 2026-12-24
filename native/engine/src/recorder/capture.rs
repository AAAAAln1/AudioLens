//! 采集端按原采样率单独计数。不要把重采样、声像衰减后的对齐轨冒充首取点。
use super::{fs, invalid, io, wav, Path, PathBuf, Segment, Track, Writer};

pub(super) fn seal(dir: &Path, track: &mut Track, obsolete: &mut Vec<PathBuf>) -> io::Result<()> {
    let Some(first) = track.journal.first() else {
        return Ok(());
    };
    let n = track.journal.iter().map(|s| s.n).sum();
    let mut segment = Segment::new(track.segments.len(), first.frame, first.session_frame, n);
    let path = track.segment_path(dir, segment.index);
    let rate = track.sample_rate;
    segment.sha256 = wav::write(&path, rate, n, |out| {
        for part in &track.journal {
            let file = track.part_path(dir, part.index);
            wav::check(&file, rate, part, out)?;
            obsolete.push(file);
        }
        Ok(())
    })?;
    track.segments.push(segment);
    track.journal.clear();
    Ok(())
}

impl Writer {
    pub(super) fn retire(&mut self, obsolete: Vec<PathBuf>) -> io::Result<()> {
        if !obsolete.is_empty() {
            // 所有轨道均发布并回读成功后，再回收已封段的秒级恢复文件。
            self.checkpoint()?;
            for file in obsolete {
                let _ = fs::remove_file(file);
            }
        }
        Ok(())
    }

    fn commit_capture(&mut self) -> io::Result<()> {
        if self.original.is_empty() {
            return Ok(());
        }
        let track = self.session.source.as_mut().ok_or_else(invalid)?;
        let n = (self.original.len() / 8) as u32;
        let start = self.original_end.ok_or_else(invalid)? - u64::from(n);
        if track.frame_count == 0 {
            track.start_frame = start;
        }
        let mut part = Segment::new(track.journal.len(), start, track.frame_count, n);
        let path = track.part_path(&self.dir, part.index);
        part.sha256 = wav::write(&path, track.sample_rate, n, |out| {
            out.write_all(&self.original)
        })?;
        track.journal.push(part);
        track.frame_count += u64::from(n);
        self.original.clear();
        self.checkpoint()
    }

    pub(super) fn flush_capture(&mut self) -> io::Result<()> {
        self.commit_capture()?;
        if let Some(track) = &mut self.session.source {
            let mut obsolete = Vec::new();
            seal(&self.dir, track, &mut obsolete)?;
            self.retire(obsolete)?;
        }
        Ok(())
    }

    pub(crate) fn capture(
        &mut self,
        at: u64,
        n: usize,
        samples: impl Fn(usize) -> [u32; 2],
    ) -> io::Result<()> {
        self.run(|w| {
            let track = w.session.source.as_ref().ok_or_else(invalid)?;
            let rate = track.sample_rate as usize;
            if n == 0
                || at.checked_add(n as u64).is_none()
                || w.original_end.is_some_and(|end| at != end)
            {
                return Err(invalid());
            }
            for i in 0..n {
                for sample in samples(i) {
                    w.original.extend_from_slice(&sample.to_le_bytes());
                }
                w.original_end = Some(at + i as u64 + 1);
                if w.original.len() == rate * 8 {
                    w.commit_capture()?;
                    if w.session
                        .source
                        .as_ref()
                        .is_some_and(|s| s.journal.len() == 60)
                    {
                        w.flush_capture()?;
                    }
                }
            }
            Ok(())
        })
    }
}
