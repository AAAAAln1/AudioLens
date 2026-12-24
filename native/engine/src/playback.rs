//! 有限时长的原生诊断。实时段只投递定长记录，停流后才序列化，不保存人声。
use crate::devices::Devices;
use crate::graph::{Counters, Graph};
use crate::lifecycle::{Control, Phase, Session};
use crate::stream::{frequency, tick, Input, Opened, Output, Priority, Sample};
use crate::{Fault, Result};
use serde::Serialize;
use windows::Win32::Foundation::{WAIT_OBJECT_0, WAIT_TIMEOUT};
use windows::Win32::System::Threading::WaitForMultipleObjects;

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Trace {
    pub source: &'static str,
    pub session: Session,
    pub qpc_hz: i64,
    pub start: i64,
    pub end: i64,
    pub output: Opened,
    pub input: Option<Opened>,
    pub frames: String,
    pub counters: Counters,
    pub render: Vec<Sample>,
    pub capture: Vec<Sample>,
    pub dropped_events: u64,
    pub error: Option<Fault>,
}

fn slots(stream: &Opened, seconds: u32) -> Result<Vec<Sample>> {
    let rate = stream.current.format.rate;
    let count = (seconds + 2) * rate.div_ceil(stream.current.frames) * 2;
    if count > 2_000_000 {
        return Err(Fault::Overload);
    }
    let mut trace = vec![Sample::default(); count as usize];
    trace.clear();
    Ok(trace)
}

fn push(trace: &mut Vec<Sample>, sample: Sample, lost: &mut u64) -> Result<()> {
    if trace.len() == trace.capacity() {
        *lost += 1;
        return Err(Fault::Overload);
    }
    trace.push(sample);
    Ok(())
}

impl Trace {
    fn pump(
        &mut self,
        output: &Output,
        input: Option<&Input>,
        graph: &mut Graph,
        control: &Control,
        seconds: u32,
    ) -> Result<()> {
        let handles = [
            output.stream.event(),
            input.map(|i| i.stream.event()).unwrap_or_default(),
        ];
        let events = &handles[..1 + usize::from(input.is_some())];
        let stop_at = self.start + i64::from(seconds) * self.qpc_hz;
        let mut last_render = self.start;
        let mut last_capture = self.start;
        while !control.stopped() {
            // 只等设备事件，停止/失效不依赖 UI。包处理次数在每次唤醒时有上限。
            let r = unsafe { WaitForMultipleObjects(events, false, 50) };
            let enter = tick()?;
            if enter - last_render > self.qpc_hz
                || input.is_some() && enter - last_capture > self.qpc_hz
            {
                return Err(Fault::Timeout);
            }
            if r == WAIT_OBJECT_0 {
                if let Some(sample) = output.submit(graph, control, input.is_none(), enter)? {
                    last_render = enter;
                    push(&mut self.render, sample, &mut self.dropped_events)?;
                }
            } else if r.0 == WAIT_OBJECT_0.0 + 1 {
                let device = input.ok_or(Fault::Internal)?;
                let mut at = enter;
                for _ in 0..32 {
                    let Some(sample) = device.packet(graph, at)? else {
                        break;
                    };
                    last_capture = at;
                    push(&mut self.capture, sample, &mut self.dropped_events)?;
                    at = tick()?;
                }
            } else if r != WAIT_TIMEOUT {
                return Err(Fault::DeviceLost);
            }
            if enter >= stop_at {
                break;
            }
        }
        if self.render.is_empty() || (input.is_some() && self.capture.is_empty()) {
            return Err(Fault::Timeout);
        }
        Ok(())
    }
}

pub struct Request<'a> {
    pub output: &'a str,
    pub input: Option<&'a str>,
    pub monitor_confirmed: bool,
    pub seconds: u32,
    pub short: bool,
}

pub fn run(devices: &Devices, request: Request<'_>, control: &Control) -> Result<Trace> {
    run_with_graph(devices, request, control, |_, _, _| Ok(()))
}

/// 开流前完成控制通道和外部资源绑定。回调循环不访问配置闭包。
pub fn run_with_graph(
    devices: &Devices,
    request: Request<'_>,
    control: &Control,
    setup: impl FnOnce(&mut Graph, &Opened, u32) -> Result<()>,
) -> Result<Trace> {
    if !(1..=660).contains(&request.seconds) || control.stopped() {
        return Err(Fault::InvalidParam);
    }
    let mut session = Session::default();
    let epoch = session.prepare(request.input.is_none() || request.monitor_confirmed)?;
    let mut output = Output::open(devices, request.output, request.short)?;
    let mut input = request
        .input
        .map(|id| Input::open(devices, id, request.short))
        .transpose()?;
    let source = input.as_ref().map(|s| s.stream.info.clone());
    let target = output.stream.info.clone();
    let mut graph = Graph::new(
        target.current.format.rate,
        source
            .as_ref()
            .map(|s| (s.current.format.rate, s.current.frames)),
    )?;
    setup(&mut graph, &target, epoch)?;
    session.advance(epoch, Phase::Ready)?;
    let mut trace = Trace {
        session,
        source: if source.is_some() {
            "wasapi-duplex"
        } else {
            "wasapi-output-silence"
        },
        qpc_hz: frequency()?,
        start: 0,
        end: 0,
        frames: String::new(),
        counters: graph.counters(),
        render: slots(&target, request.seconds)?,
        capture: source
            .as_ref()
            .map(|s| slots(s, request.seconds))
            .transpose()?
            .unwrap_or_default(),
        input: source,
        output: target,
        dropped_events: 0,
        error: None,
    };
    let priority = Priority::enter()?;
    let work = (|| {
        if let Some(s) = &mut input {
            s.stream.start()?;
        }
        output.stream.start()?;
        trace.session.advance(epoch, Phase::Running)?;
        trace.start = tick()?;
        trace.pump(
            &output,
            input.as_ref(),
            &mut graph,
            control,
            request.seconds,
        )
    })();
    trace.end = tick()?;
    let render_stop = output.stream.stop();
    let capture_stop = input.as_mut().map_or(Ok(()), |s| s.stream.stop());
    drop(priority);
    if let Err(error) = work.and(render_stop).and(capture_stop) {
        trace.session.fail(epoch, error, control);
        trace.error = Some(error);
    } else {
        trace.session.advance(epoch, Phase::Stopping)?;
        trace.session.advance(epoch, Phase::Idle)?;
    }
    trace.counters = graph.counters();
    trace.frames = graph.frame().to_string();
    graph.finish_fixture(trace.error.is_none())?;
    Ok(trace)
}
