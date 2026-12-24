use super::{Fault, Graph, Path, Result};
use crate::record_queue::{connect, Clock, Deck};

impl Graph {
    /// 系统声和可选麦克风由两个独立时钟驱动。EQ 只处理系统声，麦克风独立高通、降噪和压缩。
    pub fn system_audio(
        rate: u32,
        source: (u32, u32),
        microphone: Option<(u32, u32, f64)>,
    ) -> Result<Self> {
        let mic = microphone.map(|(r, period, _)| (r, period));
        let mut graph = Self::mixed(rate, [Some(source), mic, None, None])?;
        graph.system = true;
        if let Some((_, _, db)) = microphone {
            if !(-24.0..=12.0).contains(&db) || (db * 2.).fract() != 0. {
                return Err(Fault::InvalidParam);
            }
            let mut scene = crate::mixer::Scene::default();
            scene.channels[0] = Some(Default::default());
            scene.channels[1] = Some(
                [
                    ("input.gainDb", db),
                    ("hpfOn", 1.),
                    ("hpf", 80.),
                    ("noise", 6.),
                    ("essOn", 1.),
                    ("compOn", 1.),
                    ("ratio", 3.),
                ]
                .into_iter()
                .map(|(k, v)| (k.to_owned(), v))
                .collect(),
            );
            let Path::Mixed(m) = &mut graph.path else {
                return Err(Fault::Internal);
            };
            m.mixer.apply(&scene.prepare(rate)?)?;
        }
        Ok(graph)
    }

    #[cfg(windows)]
    pub(crate) fn fixture(&mut self, source: crate::fixture::Source) -> Result<()> {
        match &mut self.path {
            Path::Mixed(m) if m.silence && m.media.is_none() && m.mixer.frame() == 0 => {
                m.fixture = Some(source);
                Ok(())
            }
            _ => Err(Fault::PermissionDenied),
        }
    }
    #[cfg(windows)]
    pub(crate) fn finish_fixture(&mut self, success: bool) -> Result<()> {
        let at = self.frame();
        if let Path::Mixed(m) = &mut self.path {
            if let Some(source) = &mut m.fixture {
                source.finish(at, success)?;
            }
        }
        Ok(())
    }

    #[cfg(windows)]
    pub fn media(&mut self, suppressed: bool) -> Result<crate::media::Player> {
        let Path::Mixed(m) = &mut self.path else {
            return Err(Fault::Unsupported);
        };
        if !m.silence || m.mixer.frame() != 0 || m.fixture.is_some() || m.media.is_some() {
            return Err(Fault::DeviceBusy);
        }
        let (player, reader) = crate::media::pair(self.rate, suppressed);
        m.media = Some(reader);
        Ok(player)
    }

    /// 开流前绑定真实源布局。没有对应干轨、时钟或权限的配置不能按六轨成功返回。
    pub fn recording(&mut self, channels: Option<usize>) -> Result<Deck> {
        let Path::Mixed(mix) = &self.path else {
            return Err(Fault::Unsupported);
        };
        if self.recording.is_some() || self.frame() != 0 || mix.fixture.is_some() {
            return Err(Fault::DeviceBusy);
        }
        let source = match (&self.ports[0].source, channels) {
            (None, None) if mix.silence => None,
            (Some(port), Some(c @ 1..=2))
                if self.system || self.ports[1..].iter().all(|p| p.source.is_none()) =>
            {
                Some((port.input_rate as u32, c))
            }
            _ => return Err(Fault::Unsupported),
        };
        let (deck, tap) = connect(self.rate, source);
        self.recording = Some(tap);
        Ok(deck)
    }

    pub fn finish_recording(&mut self, success: bool) {
        let frame = self.frame();
        if let Some(tap) = &mut self.recording {
            tap.finish(frame, success);
        }
    }

    pub fn push(&mut self, pcm: Option<&[f32]>, channels: usize, frames: usize) -> Result<()> {
        self.packet(pcm, channels, frames, Clock::default())
    }
    pub fn packet(
        &mut self,
        pcm: Option<&[f32]>,
        channels: usize,
        frames: usize,
        clock: Clock,
    ) -> Result<()> {
        let at = self.ports[0].counters.input_frames;
        self.enqueue(0, pcm, channels, frames)?;
        if let Some(tap) = &mut self.recording {
            tap.input(at, pcm, channels, frames, clock);
        }
        Ok(())
    }
    pub fn push_channel(
        &mut self,
        index: usize,
        pcm: Option<&[f32]>,
        channels: usize,
        frames: usize,
    ) -> Result<()> {
        if index == 0 {
            self.push(pcm, channels, frames)
        } else {
            self.enqueue(index, pcm, channels, frames)
        }
    }
}
