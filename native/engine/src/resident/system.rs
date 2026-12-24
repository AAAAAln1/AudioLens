//! 系统声音来自指定的播放端点。仅第二台设备可接收处理声，同一设备固定提交 SILENT。
use super::{
    frequency, tick, Graph, Input, Output, Progress, Result, WaitForMultipleObjects, WAIT_OBJECT_0,
    WAIT_TIMEOUT,
};
use crate::{devices::Devices, Fault};
use windows::Win32::Media::Audio::AUDCLNT_BUFFERFLAGS_DATA_DISCONTINUITY;

#[derive(Clone, Debug)]
pub struct SystemRoute {
    pub source: String,
    pub destination: Option<String>,
    pub mic: Option<String>,
    pub mic_gain_db: f64,
}

impl SystemRoute {
    pub fn validate(&self) -> Result<()> {
        let key = |id: &String| {
            id.len() == 64
                && id
                    .bytes()
                    .all(|c| c.is_ascii_digit() || (b'a'..=b'f').contains(&c))
        };
        if !key(&self.source)
            || !self.destination.iter().all(key)
            || !self.mic.iter().all(key)
            || !(-24.0..=12.0).contains(&self.mic_gain_db)
            || (self.mic_gain_db * 2.).fract() != 0.
            || (self.mic.is_none() && self.mic_gain_db != 0.)
        {
            return Err(Fault::InvalidParam);
        }
        if self.destination.as_ref() == Some(&self.source)
            || self.mic.as_ref() == Some(&self.source)
            || (self.mic.is_some() && self.mic == self.destination)
        {
            return Err(Fault::RouteCycle);
        }
        Ok(())
    }
    pub fn output(&self) -> &str {
        self.destination.as_deref().unwrap_or(&self.source)
    }
    pub fn suppressed(&self) -> bool {
        self.destination.is_none()
    }
}

pub(super) struct Capture {
    pub system: Input,
    pub mic: Option<Input>,
    clock: Option<Output>,
}

fn drain(input: &Input, graph: &mut Graph, port: usize) -> Result<Option<i64>> {
    let mut captured = None;
    for _ in 0..32 {
        let Some(sample) = input.packet_on(graph, tick()?, port)? else {
            break;
        };
        if sample.flags & AUDCLNT_BUFFERFLAGS_DATA_DISCONTINUITY.0 as u32 != 0
            && graph.port_counters()[port].input_frames > u64::from(sample.frames)
        {
            return Err(Fault::DeviceLost);
        }
        captured = Some(sample.leave);
    }
    Ok(captured)
}

impl Capture {
    pub fn open(devices: &Devices, route: &SystemRoute) -> Result<Self> {
        route.validate()?;
        let clock = route
            .destination
            .as_ref()
            .map(|_| Output::open(devices, &route.source, false))
            .transpose()?;
        let system = Input::loopback(devices, &route.source)?;
        let mic = route
            .mic
            .as_deref()
            .map(|id| Input::open(devices, id, false))
            .transpose()?;
        Ok(Self { system, mic, clock })
    }
    pub fn start(&mut self) -> Result<()> {
        self.system.stream.start()?;
        if let Some(input) = &mut self.mic {
            input.stream.start()?;
        }
        if let Some(out) = &mut self.clock {
            out.stream.start()?;
        }
        Ok(())
    }
    pub fn stop(&mut self) -> Result<()> {
        let a = self.system.stream.stop();
        let b = self.mic.as_mut().map_or(Ok(()), |s| s.stream.stop());
        let c = self.clock.as_mut().map_or(Ok(()), |s| s.stream.stop());
        a.and(b).and(c)
    }
    pub fn pump(&self, out: &Output, graph: &mut Graph, progress: &Progress) -> Result<()> {
        let hz = frequency()?;
        let mut last = tick()?;
        let mut system_at = last;
        let mut mic_at = last;
        let mut events = [
            out.stream.event(),
            self.system.stream.event(),
            Default::default(),
            Default::default(),
        ];
        let mut count = 2;
        if let Some(mic) = &self.mic {
            events[count] = mic.stream.event();
            count += 1;
        }
        if let Some(clock) = &self.clock {
            events[count] = clock.stream.event();
            count += 1;
        }
        let silent = self.clock.is_none();
        if silent != (out.stream.info.endpoint_id == self.system.stream.info.endpoint_id) {
            return Err(Fault::RouteCycle);
        }
        while !progress.control.stopped() {
            let wake = unsafe { WaitForMultipleObjects(&events[..count], false, 50) };
            let now = tick()?;
            if now - last > hz || now - system_at > hz || (self.mic.is_some() && now - mic_at > hz)
            {
                return Err(Fault::Timeout);
            }
            if wake == WAIT_TIMEOUT {
                if !out.is_alive() {
                    return Err(Fault::DeviceLost);
                }
                continue;
            }
            let index = wake.0.wrapping_sub(WAIT_OBJECT_0.0) as usize;
            if index >= count {
                return Err(Fault::DeviceLost);
            }
            if self.clock.is_some() && index == count - 1 {
                if let Some(clock) = &self.clock {
                    clock.keep_clock()?;
                }
            }
            // 输出同时就绪时先取所有已交付的包，避免两个时钟同相导致人为欠载。
            if index <= 1 {
                system_at = drain(&self.system, graph, 0)?.unwrap_or(system_at);
            }
            if let Some(mic) = &self.mic {
                if index == 2 || index == 0 {
                    mic_at = drain(mic, graph, 1)?.unwrap_or(mic_at);
                }
            }
            if index == 0 {
                let muted = progress.control.muted();
                if let Some(sample) = out.submit(graph, &progress.control, silent, now)? {
                    progress.levels.publish(graph);
                    progress.publish(sample, muted);
                    last = now;
                }
            }
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn one_device_cannot_return_audio_to_itself() {
        let mut route = SystemRoute {
            source: "a".repeat(64),
            destination: None,
            mic: None,
            mic_gain_db: 0.,
        };
        assert!(route.validate().is_ok() && route.suppressed() && route.output() == route.source);
        route.destination = Some(route.source.clone());
        assert_eq!(route.validate(), Err(Fault::RouteCycle));
        route.destination = Some("b".repeat(64));
        assert!(route.validate().is_ok() && !route.suppressed());
        route.mic = route.destination.clone();
        assert_eq!(route.validate(), Err(Fault::RouteCycle));
        route.mic = Some("c".repeat(64));
        for gain in [-24.5, 12.5, -3.25, f64::NAN] {
            route.mic_gain_db = gain;
            assert_eq!(route.validate(), Err(Fault::InvalidParam));
        }
    }
}
