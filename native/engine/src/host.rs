//! 仅接受父进程专有管道。RPC id 只关联请求，音频事务仍用公共 requestId 和版本校验。
mod apo;
mod global_guard;
mod media;
mod record;
use super::{emit, Devices, Fault, Result};
pub use apo::serve_apo;
use audiolens_engine::resident::{Resident, Signals, SystemRoute};
use audiolens_engine::transaction::Command;
use global_guard::GlobalGuard;
use record::Recorder;
use serde::Deserialize;
use serde_json::{json, Value};
use std::io::{self, BufRead, IsTerminal, Read};
use std::sync::mpsc::{self, RecvTimeoutError};
use std::time::{Duration, Instant};
use windows::core::w;
use windows::Win32::Foundation::{CloseHandle, GetLastError, ERROR_ALREADY_EXISTS, HANDLE};
use windows::Win32::System::Threading::CreateMutexW;

const MAX_BYTES: u64 = 65_536;

// 互斥对象仅用于标记同一 Windows 会话内的实例。进程崩溃后由系统关闭句柄。
struct Instance(HANDLE);

impl Instance {
    fn claim() -> Result<Self> {
        unsafe {
            let handle = CreateMutexW(None, false, w!("Local\\AudioLens.Live.Native.v1"))
                .map_err(|_| Fault::PermissionDenied)?;
            let guard = Self(handle);
            if GetLastError() == ERROR_ALREADY_EXISTS {
                return Err(Fault::DeviceBusy);
            }
            Ok(guard)
        }
    }
}
impl Drop for Instance {
    fn drop(&mut self) {
        unsafe {
            let _ = CloseHandle(self.0);
        }
    }
}

#[derive(Deserialize)]
#[serde(tag = "op", rename_all = "camelCase", deny_unknown_fields)]
enum Rpc {
    Command {
        id: u32,
        command: Value,
    },
    Record {
        id: u32,
        command: Value,
    },
    PrepareMedia {
        id: u32,
        command: Value,
        path: Option<String>,
    },
    DiscardMedia {
        id: u32,
        request: String,
    },
    Media {
        id: u32,
        command: Value,
    },
    Snapshot {
        id: u32,
    },
    Devices {
        id: u32,
    },
    Emergency {
        id: u32,
    },
    ClearEmergencyMute {
        id: u32,
        confirm: bool,
    },
    Close {
        id: u32,
    },
}

fn next_line(input: &mut impl BufRead) -> Result<Option<Rpc>> {
    let mut line = Vec::new();
    let len = input
        .take(MAX_BYTES + 1)
        .read_until(b'\n', &mut line)
        .map_err(|_| Fault::Internal)?;
    if len == 0 {
        return Ok(None);
    }
    if len as u64 > MAX_BYTES || line.last() != Some(&b'\n') {
        return Err(Fault::InvalidParam);
    }
    serde_json::from_slice(&line)
        .map(Some)
        .map_err(|_| Fault::InvalidParam)
}

fn reader(signals: Signals, sender: mpsc::SyncSender<Result<Rpc>>) {
    let mut input = io::stdin().lock();
    loop {
        let request = match next_line(&mut input) {
            Ok(Some(rpc)) => rpc,
            Ok(None) => break,
            Err(reason) => {
                let _ = sender.try_send(Err(reason));
                break;
            }
        };
        if matches!(request, Rpc::Emergency { .. }) {
            signals.emergency();
        }
        let closing = matches!(request, Rpc::Close { .. });
        // 父进程写入超过协议容量时关流，不能让队列挤占紧急通道。
        if sender.try_send(Ok(request)).is_err() {
            break;
        }
        if closing {
            return;
        }
    }
    signals.stop();
}

fn snapshot(host: &Resident, session: &str, recorder: &Recorder) -> Value {
    let info = host.output();
    let mut value = json!({"state":"running", "mode":"silence", "sessionId":session,
        "epoch":host.epoch, "channelId":"main", "revision":host.console.revision(),
        "params":host.console.values(), "rate":info.current.format.rate,
        "periodFrames": info.current.frames, "bufferFrames":info.buffer_frames,
        "outputId":info.endpoint_id, "inputId":Value::Null,
        "frame":host.signals.frames().to_string(), "callbacks":host.signals.callbacks(),
        "emergency":host.signals.muted_from().is_some()});
    if let Some(source) = &host.input {
        value["mode"] = json!("monitor");
        value["inputId"] = json!(source.endpoint_id);
        value["inputRate"] = json!(source.current.format.rate);
        value["inputChannels"] = json!(source.current.format.channels);
        value["inputPeriodFrames"] = json!(source.current.frames);
        value["levels"] = json!(host.signals.levels());
        if let Some(route) = &host.route {
            value["mode"] = json!("loopback");
            if host.takeover {
                value["takeover"] = json!(true);
            }
            value["micId"] = json!(route.mic);
            value["micGainDb"] = json!(route.mic_gain_db);
            value["outputSuppressed"] = json!(route.suppressed());
        }
    }
    if let Some(player) = &host.player {
        let p = player.current();
        value["playback"] = p.payload(player.suppressed());
        if !p.empty() {
            value["mode"] = json!("playback");
            value["levels"] = json!(host.signals.levels());
        }
    }
    recorder.append(&mut value, host);
    value
}

fn reply(id: u32, response: impl serde::Serialize) -> Result<()> {
    emit(&json!({"id":id, "result": response}))
}

fn reject(id: u32, reason: Fault, host: &Resident) -> Result<()> {
    reply(
        id,
        json!({"status":"rejected", "reasonCode":reason, "revision":host.console.revision()}),
    )
}

fn process(
    devices: &Devices,
    session: &str,
    host: &mut Resident,
    takeover: &mut Option<GlobalGuard>,
) -> Result<()> {
    fn sync_retarget(host: &Resident, takeover: &mut Option<GlobalGuard>) -> Result<()> {
        if let Some(next) = host.signals.take_retarget() {
            if let Some(guard) = takeover.as_mut() {
                guard.retarget(&next)?;
            }
        }
        Ok(())
    }
    let enabled: Vec<_> = host
        .console
        .values()
        .keys()
        .filter(|id| host.console.enabled(id))
        .collect();
    if takeover.as_mut().is_some_and(GlobalGuard::exited) {
        return Err(Fault::IncompleteSession);
    }
    let mut recorder = Recorder::new();
    let mut media = media::Transport::default();
    emit(
        &json!({"event":"ready", "snapshot":snapshot(host,session,&recorder), "enabled":enabled}),
    )?;
    let (tx, rx) = mpsc::sync_channel(32);
    let signals = host.signals.clone();
    std::thread::spawn(move || reader(signals, tx));
    loop {
        sync_retarget(host, takeover)?;
        if takeover.as_mut().is_some_and(GlobalGuard::exited) {
            return Err(Fault::IncompleteSession);
        }
        if let Some(receipt) = host.console.poll()? {
            if recorder.tapping() {
                host.deck.patch(&receipt);
            }
            emit(&json!({"event":"applied", "receipt":receipt}))?;
        }
        recorder.poll(host, session)?;
        media.poll(host, session, &recorder)?;
        let rpc = match rx.recv_timeout(Duration::from_millis(1)) {
            Ok(r) => r?,
            Err(RecvTimeoutError::Timeout) => {
                host.check()?;
                continue;
            }
            Err(RecvTimeoutError::Disconnected) => {
                host.close()?;
                return if takeover.is_some() {
                    Err(Fault::IncompleteSession)
                } else {
                    Ok(())
                };
            }
        };
        match rpc {
            Rpc::Close { id } => {
                sync_retarget(host, takeover)?;
                // 先条件恢复 Windows 默认播放，再停止处理，避免归还期间无声。
                let restored = takeover.as_mut().is_none_or(|guard| {
                    host.signals.muted_from().is_none() && guard.restore().is_ok()
                });
                host.close()?;
                if !restored {
                    reject(id, Fault::IncompleteSession, host)?;
                    return Err(Fault::IncompleteSession);
                }
                return reply(
                    id,
                    json!({
                        "state":"idle",
                        "frame":host.signals.frames().to_string(),
                        "restored":restored
                    }),
                );
            }
            Rpc::Devices { id } => match devices.list(false) {
                Ok(endpoints) => reply(id, endpoints)?,
                Err(reason) => reject(id, reason, host)?,
            },
            // 旧播放游标不能配上下一次驱动提交后的图帧。期间跳过一次遥测，操作事件仍然可靠发布。
            Rpc::Snapshot { id } if media.committing() => reject(id, Fault::DeviceBusy, host)?,
            Rpc::Snapshot { id } => {
                host.check()?;
                reply(id, snapshot(host, session, &recorder))?;
            }
            Rpc::PrepareMedia { id, command, path } => {
                host.check()?;
                if let Err(e) = media.prepare(host, &recorder, session, id, command, path) {
                    reject(id, e, host)?;
                }
            }
            Rpc::DiscardMedia { id, request } => {
                media.discard(host, &request)?;
                reply(id, json!({"status":"discarded"}))?;
            }
            Rpc::Media { id, command } => {
                host.check()?;
                if let Err(e) = media.submit(host, &recorder, session, id, command) {
                    reject(id, e, host)?;
                }
            }
            Rpc::Record { id, .. } if media.committing() => {
                reject(id, Fault::RevisionConflict, host)?
            }
            Rpc::Record { id, command } => {
                host.check()?;
                match recorder.submit(id, command, host, session) {
                    Ok(()) => recorder.publish(host, session)?,
                    Err(reason) => reject(id, reason, host)?,
                }
            }
            Rpc::Command { id, .. } if recorder.changing() || media.committing() => {
                reject(id, Fault::RevisionConflict, host)?
            }
            Rpc::Command { id, command } => match serde_json::from_value::<Command>(command)
                .map_err(|_| Fault::InvalidParam)
                .and_then(|validated| host.console.submit(validated))
            {
                Ok(receipt) => reply(id, receipt)?,
                Err(reason) => reject(id, reason, host)?,
            },
            Rpc::Emergency { id } => {
                let start = Instant::now();
                while host.signals.muted_from().is_none() {
                    host.check()?;
                    if start.elapsed() > Duration::from_secs(1) {
                        return Err(Fault::Timeout);
                    }
                    std::thread::sleep(Duration::from_millis(1));
                }
                // 静音可能在刚归还缓冲后到达。先发布已提交的旧播放边界，防止其晚于静音回执。
                media.poll(host, session, &recorder)?;
                reply(
                    id,
                    json!({"status":"applied", "emergency":true,
                    "appliedFrame":host.signals.muted_from().ok_or(Fault::Internal)?.to_string(),
                    "epoch":host.epoch, "revision":host.console.revision()}),
                )?;
            }
            Rpc::ClearEmergencyMute { id, .. } => reject(id, Fault::Unsupported, host)?,
        }
    }
}

fn system_route(args: &[String], approved: Option<&str>) -> Result<SystemRoute> {
    let [_, output, source, mode, mic, gain] = args else {
        return Err(Fault::InvalidParam);
    };
    if approved != Some(if mic == "-" { "system" } else { "system-mic" }) {
        return Err(Fault::PermissionDenied);
    }
    let destination = match mode.as_str() {
        "silent" if output == source => None,
        "listen" => Some(output.clone()),
        _ => return Err(Fault::InvalidParam),
    };
    let route = SystemRoute {
        source: source.clone(),
        destination,
        mic: (mic != "-").then(|| mic.clone()),
        mic_gain_db: gain.parse().map_err(|_| Fault::InvalidParam)?,
    };
    route.validate()?;
    Ok(route)
}

fn validate_takeover(route: &SystemRoute, flag: &str) -> Result<()> {
    route.validate()?;
    if flag != "1" || route.destination.is_none() || route.mic.is_some() || route.mic_gain_db != 0.0
    {
        return Err(Fault::InvalidParam);
    }
    Ok(())
}

pub fn serve(
    devices: &Devices,
    args: &[String],
    monitor: bool,
    media: bool,
    loopback: bool,
) -> Result<()> {
    if io::stdin().is_terminal() || io::stdout().is_terminal() {
        return Err(Fault::PermissionDenied);
    }
    let session = args.first().ok_or(Fault::InvalidParam)?;
    let short = monitor && args.get(3).is_some_and(|s| s == "--short");
    let valid_args = match (monitor, media, loopback) {
        (true, false, false) => args.len() == 3 + usize::from(short),
        (false, _, false) => args.len() <= 2,
        (false, false, true) => args.len() == 6,
        _ => false,
    };
    if !valid_args || session.len() != 32 || !session.bytes().all(|c| c.is_ascii_hexdigit()) {
        return Err(Fault::InvalidParam);
    }
    let _instance = Instance::claim()?;
    let selected = devices
        .list(false)?
        .into_iter()
        .find(|d| {
            d.kind == "audiooutput"
                && args
                    .get(1)
                    .map_or_else(|| d.roles.contains(&"multimedia"), |id| *id == d.id)
        })
        .ok_or(Fault::DeviceLost)?;
    let mut takeover: Option<GlobalGuard> = None;
    let mut host = if loopback {
        let route = system_route(args, std::env::var("AUDIOLENS_CAPTURE").ok().as_deref())?;
        let endpoints = devices.list(false)?;
        let available = |kind, key: &str| {
            endpoints
                .iter()
                .any(|d| d.id == key && d.kind == kind && d.reason_code.is_none())
        };
        if selected.id != route.output()
            || !available("audiooutput", &route.source)
            || !available("audiooutput", &selected.id)
            || route
                .mic
                .as_ref()
                .is_some_and(|mic| !available("audioinput", mic))
        {
            return Err(Fault::DeviceLost);
        }
        if std::env::var_os("AUDIOLENS_TAKEOVER").is_some() {
            let flag = std::env::var("AUDIOLENS_TAKEOVER").map_err(|_| Fault::InvalidParam)?;
            validate_takeover(&route, &flag)?;
            let source = route.source.clone();
            let defaults = devices.verify_takeover(&source, &selected.id)?;
            // Resident 等到真实回环输入与输出回调就绪后，才允许监护者切换默认设备。
            let mut resident = Resident::loopback_takeover(route, session.clone())?;
            takeover = Some(GlobalGuard::start(
                session,
                &source,
                &selected.id,
                &defaults,
            )?);
            resident.takeover = true;
            resident
        } else {
            Resident::loopback(route, session.clone())?
        }
    } else if monitor {
        // 仅接受启动时已在本机核对过方向的输入和显式输出。设备失效不回退默认端点。
        let input = devices
            .list(false)?
            .into_iter()
            .find(|d| d.kind == "audioinput" && d.id == args[2] && d.reason_code.is_none())
            .ok_or(Fault::DeviceLost)?;
        Resident::monitor(selected.id, input.id, session.clone(), short)?
    } else if media {
        let suppressed = match std::env::var("AUDIOLENS_MEDIA_OUTPUT").as_deref() {
            Ok("program") => false,
            Ok("suppressed") => true,
            _ => return Err(Fault::PermissionDenied),
        };
        Resident::media(selected.id, session.clone(), suppressed)?
    } else {
        Resident::silence(selected.id, session.clone())?
    };
    let outcome = process(devices, session, &mut host, &mut takeover);
    if takeover.is_some() && outcome.is_err() {
        return Err(Fault::IncompleteSession);
    }
    outcome
}

#[cfg(test)]
mod tests;
