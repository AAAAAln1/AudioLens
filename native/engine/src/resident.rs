//! 常驻四路三总线宿主。默认不创建采集流，双工路径只打开本机确认的两个端点。
use crate::console::Console;
use crate::devices::Devices;
use crate::graph::Graph;
use crate::lifecycle::{Control, Phase, Session};
use crate::media::Player;
use crate::record_queue::Deck;
use crate::stream::{frequency, tick, Input, Opened, Output, Priority, Sample};
use crate::{Fault, Result};
use std::sync::atomic::{AtomicU64, Ordering::*};
use std::sync::{mpsc, Arc, Mutex};
use std::thread::JoinHandle;
use std::time::Duration;
use windows::Win32::Foundation::{WAIT_OBJECT_0, WAIT_TIMEOUT};
use windows::Win32::System::Threading::WaitForMultipleObjects;
mod levels;
mod system;
use levels::Levels;
pub use system::SystemRoute;

#[derive(Default)]
struct Progress {
    frames: AtomicU64,
    callbacks: AtomicU64,
    muted_from: AtomicU64,
    control: Control,
    levels: Levels,
    retarget: Mutex<Option<String>>,
}

impl Progress {
    // 只有成功提交的驱动块才推进时间线。0 预留给“尚未观察到紧急静音”。
    fn publish(&self, sample: Sample, muted_at_entry: bool) {
        self.frames
            .store(sample.graph_frame + u64::from(sample.frames), Release);
        self.callbacks.fetch_add(1, Relaxed);
        if muted_at_entry && self.muted_from.load(Relaxed) == 0 {
            self.muted_from.store(sample.graph_frame + 1, Release);
        }
    }
}

#[derive(Clone)]
pub struct Signals(Arc<Progress>);

impl Signals {
    pub fn emergency(&self) {
        self.0.control.emergency();
    }
    pub fn stop(&self) {
        self.0.control.stop();
    }
    pub fn muted_from(&self) -> Option<u64> {
        self.0.muted_from.load(Acquire).checked_sub(1)
    }
    pub fn frames(&self) -> u64 {
        self.0.frames.load(Acquire)
    }
    pub fn callbacks(&self) -> u64 {
        self.0.callbacks.load(Acquire)
    }
    pub fn levels(&self) -> Option<[[f64; 4]; 3]> {
        self.0.levels.read()
    }
    pub fn request_retarget(&self, id: &str) {
        if let Ok(mut target) = self.0.retarget.lock() {
            *target = Some(id.to_owned());
        }
    }
    pub fn take_retarget(&self) -> Option<String> {
        self.0.retarget.lock().ok().and_then(|mut target| target.take())
    }
}

fn pump(
    out: &Output,
    input: Option<&Input>,
    graph: &mut Graph,
    progress: &Progress,
    media: Option<bool>,
) -> Result<()> {
    let hz = frequency()?;
    let mut last = tick()?;
    let mut captured = last;
    let handles = [
        out.stream.event(),
        input.map(|v| v.stream.event()).unwrap_or_default(),
    ];
    let events = &handles[..1 + usize::from(input.is_some())];
    while !progress.control.stopped() {
        let wake = unsafe { WaitForMultipleObjects(events, false, 50) };
        let enter = tick()?;
        if enter - last > hz || (input.is_some() && enter - captured > hz) {
            return Err(Fault::Timeout);
        }
        if wake == WAIT_TIMEOUT {
            continue;
        }
        if wake.0 == WAIT_OBJECT_0.0 + 1 {
            let source = input.ok_or(Fault::DeviceLost)?;
            // 限制每次唤醒处理的包数。未获新的采集包时绝不沿用上一块。
            for _ in 0..32 {
                let Some(sample) = source.packet(graph, tick()?)? else {
                    break;
                };
                captured = sample.leave;
                if sample.flags
                    & windows::Win32::Media::Audio::AUDCLNT_BUFFERFLAGS_DATA_DISCONTINUITY.0 as u32
                    != 0
                    && graph.counters().input_frames > u64::from(sample.frames)
                {
                    progress.control.emergency();
                    return Err(Fault::DeviceLost);
                }
            }
            continue;
        }
        if wake != WAIT_OBJECT_0 {
            return Err(Fault::DeviceLost);
        }
        let mute = progress.control.muted();
        let silent = input.is_none() && media.unwrap_or(true);
        if let Some(sample) = out.submit(graph, &progress.control, silent, enter)? {
            if input.is_some() || media.is_some() {
                progress.levels.publish(graph);
            }
            progress.publish(sample, mute);
            last = enter;
        }
    }
    Ok(())
}

type Prepared = (
    Console,
    Arc<Mutex<Opened>>,
    Option<Opened>,
    u32,
    Deck,
    Option<Player>,
);

#[derive(Default)]
struct Setup {
    input: Option<String>,
    short: bool,
    media: Option<bool>,
    route: Option<SystemRoute>,
    retarget: bool,
}

fn stream(
    id: String,
    setup: Setup,
    session_id: String,
    signals: Signals,
    ready: mpsc::SyncSender<Prepared>,
) -> Result<()> {
    let Setup {
        input: input_id,
        short,
        media,
        route,
        retarget,
    } = setup;
    let devices = Devices::new()?;
    let mut session = Session::default();
    let epoch = session.prepare(true)?;
    let mut output = Output::open(&devices, &id, short)?;
    let info = output.stream.info.clone();
    let output_state = Arc::new(Mutex::new(info.clone()));
    let mut preferred_adapter = devices.adapter_name(&info.endpoint_id).unwrap_or_default();
    let mut input = input_id
        .as_deref()
        .map(|id| Input::open(&devices, id, short))
        .transpose()?;
    let mut system = route
        .as_ref()
        .map(|r| system::Capture::open(&devices, r))
        .transpose()?;
    let source = input
        .as_ref()
        .or_else(|| system.as_ref().map(|s| &s.system))
        .map(|s| s.stream.info.clone());
    let mut graph = if let (Some(pair), Some(route)) = (&system, &route) {
        let src = pair.system.stream.info.current;
        let mic = pair.mic.as_ref().map(|m| {
            let fmt = m.stream.info.current;
            (fmt.format.rate, fmt.frames, route.mic_gain_db)
        });
        Graph::system_audio(info.current.format.rate, (src.format.rate, src.frames), mic)?
    } else if let Some(capture) = &source {
        let clock = (capture.current.format.rate, capture.current.frames);
        Graph::mixed(info.current.format.rate, [Some(clock), None, None, None])?
    } else {
        Graph::silence_mixer(info.current.format.rate)?
    };
    if short
        && (info.current.format.rate != 48000
            || source
                .as_ref()
                .is_none_or(|s| s.current.format.rate != 48000))
    {
        return Err(Fault::Unsupported);
    }
    let console = graph.connect(&session_id, u64::from(epoch))?;
    let deck = graph.recording(source.as_ref().map(|s| s.current.format.channels as usize))?;
    let player = media
        .map(|suppressed| graph.media(suppressed))
        .transpose()?;
    session.advance(epoch, Phase::Ready)?;
    ready
        .send((console, output_state.clone(), source, epoch, deck, player))
        .map_err(|_| Fault::Internal)?;
    let priority = Priority::enter()?;
    if let Some(s) = &mut input {
        s.stream.start()?;
    }
    // 输出已预填静音。先等播放设备启动，避免回环在等待期间积压首批数据并报断流。
    output.stream.start()?;
    if let Some(s) = &mut system {
        s.start()?;
    }
    session.advance(epoch, Phase::Running)?;
    // 自动接管时输出耳机被拔掉：保持同一处理图和 Windows 接管，换到同一适配器上的扬声器继续出声。
    let can_retarget = retarget && route.as_ref().is_some_and(|r| r.destination.is_some());
    let mut switches = 0;
    let result = loop {
        let outcome = if let Some(s) = &system {
            s.pump(&output, &mut graph, &signals.0)
        } else {
            pump(&output, input.as_ref(), &mut graph, &signals.0, media)
        };
        if outcome.is_ok() {
            break outcome;
        }
        let error = outcome.err().unwrap_or(Fault::Internal);
        if !can_retarget
            || switches >= 8
            || signals.0.control.stopped()
            || !matches!(error, Fault::DeviceLost | Fault::Timeout)
        {
            break Err(error);
        }
        let Some(route) = route.as_ref() else { break Err(error) };
        let old = output.stream.info.endpoint_id.clone();
        let healthy = devices.active_render(&old).is_ok() && output.is_alive();
        if healthy {
            break Err(error);
        }
        let Some(next_id) = devices.replacement_output(
            &old,
            &route.source,
            route.mic.as_deref(),
            &preferred_adapter,
        ) else {
            break Err(error);
        };
        let Ok(mut next) = Output::open(&devices, &next_id, short) else {
            break Err(error);
        };
        if next.stream.info.current.format != output.stream.info.current.format {
            break Err(error);
        }
        let _ = output.stream.stop();
        if let Err(reason) = next.stream.start() {
            break Err(reason);
        }
        if let Some(adapter) = devices.adapter_name(&next_id) {
            preferred_adapter = adapter;
        }
        if let Ok(mut state) = output_state.lock() {
            *state = next.stream.info.clone();
        }
        signals.request_retarget(&next_id);
        switches += 1;
        output = next;
    };
    let stopped = output.stream.stop();
    let capture_stopped = input.as_mut().map_or(Ok(()), |s| s.stream.stop());
    let system_stopped = system.as_mut().map_or(Ok(()), system::Capture::stop);
    drop(priority);
    let combined = result.and(stopped).and(capture_stopped).and(system_stopped);
    graph.finish_recording(combined.is_ok());
    if let Err(reason) = combined {
        session.fail(epoch, reason, &signals.0.control);
        return Err(reason);
    }
    session.advance(epoch, Phase::Stopping)?;
    session.advance(epoch, Phase::Idle)
}

pub struct Resident {
    pub console: Console,
    output: Arc<Mutex<Opened>>,
    pub input: Option<Opened>,
    pub epoch: u32,
    pub signals: Signals,
    pub deck: Deck,
    pub player: Option<Player>,
    pub route: Option<SystemRoute>,
    pub takeover: bool,
    audio: Option<JoinHandle<Result<()>>>,
}

impl Resident {
    pub fn output(&self) -> Opened {
        self.output
            .lock()
            .map(|value| value.clone())
            .unwrap_or_else(|poisoned| poisoned.into_inner().clone())
    }
    pub fn silence(id: String, session_id: String) -> Result<Self> {
        Self::start(id, session_id, Setup::default())
    }
    pub fn media(id: String, session_id: String, suppressed: bool) -> Result<Self> {
        Self::start(
            id,
            session_id,
            Setup {
                media: Some(suppressed),
                ..Default::default()
            },
        )
    }
    pub fn loopback(route: SystemRoute, session_id: String) -> Result<Self> {
        Self::loopback_route(route, session_id, false)
    }
    pub fn loopback_takeover(route: SystemRoute, session_id: String) -> Result<Self> {
        Self::loopback_route(route, session_id, true)
    }
    fn loopback_route(route: SystemRoute, session_id: String, retarget: bool) -> Result<Self> {
        route.validate()?;
        Self::start(
            route.output().to_owned(),
            session_id,
            Setup {
                route: Some(route),
                retarget,
                ..Default::default()
            },
        )
    }

    pub fn monitor(id: String, input: String, session_id: String, short: bool) -> Result<Self> {
        if id == input
            || [&id, &input]
                .iter()
                .any(|v| v.len() != 64 || !v.bytes().all(|c| c.is_ascii_hexdigit()))
        {
            return Err(Fault::InvalidParam);
        }
        Self::start(
            id,
            session_id,
            Setup {
                input: Some(input),
                short,
                ..Default::default()
            },
        )
    }

    fn start(id: String, session_id: String, setup: Setup) -> Result<Self> {
        let short = setup.short;
        let route = setup.route.clone();
        let signals = Signals(Arc::default());
        let remote = signals.clone();
        let (tx, rx) = mpsc::sync_channel(1);
        let audio = std::thread::spawn(move || stream(id, setup, session_id, remote, tx));
        let (console, output, input, epoch, deck, player) =
            match rx.recv_timeout(Duration::from_secs(10)) {
                Ok(prepared) => prepared,
                Err(mpsc::RecvTimeoutError::Disconnected) => {
                    audio.join().map_err(|_| Fault::Internal)??;
                    return Err(Fault::Internal);
                }
                Err(mpsc::RecvTimeoutError::Timeout) => {
                    signals.stop();
                    return Err(Fault::Timeout);
                }
            };
        let mut resident = Self {
            console,
            output,
            input,
            epoch,
            signals,
            deck,
            player,
            route,
            takeover: false,
            audio: Some(audio),
        };
        let start = std::time::Instant::now();
        // 等待发生在控制线程。回环不能只凭输出时钟声称正在采集，须已收到真实输入块。
        let wait_input = short || resident.route.is_some();
        while resident.signals.frames() == 0 || (wait_input && resident.signals.levels().is_none())
        {
            resident.check()?;
            if start.elapsed() > Duration::from_secs(2) {
                return Err(Fault::Timeout);
            }
            std::thread::sleep(Duration::from_millis(1));
        }
        Ok(resident)
    }
    pub fn check(&mut self) -> Result<()> {
        if self.audio.as_ref().is_some_and(|t| !t.is_finished()) {
            return Ok(());
        }
        self.close()?;
        Err(Fault::DeviceLost)
    }
    pub fn close(&mut self) -> Result<()> {
        self.signals.stop();
        if let Some(audio) = self.audio.take() {
            let result = audio.join().unwrap_or(Err(Fault::Internal));
            // 最后一次提交可能与关流并发。先补发已生效的自动化值，再等待写盘线程收尾。
            if let Ok(Some(receipt)) = self.console.poll() {
                self.deck.patch(&receipt);
            }
            result.and(self.deck.close())?;
        }
        Ok(())
    }
}

impl Drop for Resident {
    fn drop(&mut self) {
        let _ = self.close();
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn loopback_output_preroll_is_silent_until_capture_is_ready() {
        let signals = Signals(Arc::default());
        let mut graph = Graph::system_audio(48000, (48000, 480), None).unwrap();
        let mut out = [1.; 960];
        // 先到两个输出周期，再分批送入回环数据。仅有输出进度不能宣告已收到系统声。
        for i in 0..5 {
            if i >= 2 {
                // 最后补足插值器的 16 帧前视量，恰好达到启动水位，不引入时钟漂移补偿。
                let frames = if i == 4 { 16 } else { 480 };
                graph
                    .push(Some(&[0.125; 960][..frames * 2]), 2, frames)
                    .unwrap();
            }
            graph.output(&mut out, 2, &signals.0.control).unwrap();
            signals.0.levels.publish(&graph);
            if i < 4 {
                assert_eq!(out, [0.; 960]);
                assert!(signals.levels().is_none());
            }
        }
        assert_eq!(signals.levels().unwrap()[0], [0.125; 4]);
        assert!(out.iter().any(|v| *v > 0.));
        assert_eq!(graph.counters().underflows, 0);
        assert_eq!(graph.counters().overflows, 0);
    }

    #[test]
    fn emergency_tracks_first_completed_block_and_stays_latched() {
        for first in [0, 127, 4_294_967_297] {
            let signals = Signals(Arc::default());
            signals.emergency();
            assert_eq!(signals.muted_from(), None);
            for frame in [first, first + 513] {
                let sample = Sample {
                    graph_frame: frame,
                    frames: 513,
                    ..Sample::default()
                };
                signals.0.publish(sample, true);
                assert_eq!(signals.frames(), frame + 513);
                assert_eq!(signals.muted_from(), Some(first));
            }
            signals.stop();
            assert!(signals.0.control.stopped());
            assert_eq!(signals.callbacks(), 2);
        }
    }
}
