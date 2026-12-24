use super::{emit, next_line, reply, Devices, Fault, Instance, Result, Rpc};
use audiolens_engine::apo_host::ApoHost;
use audiolens_engine::transaction::{Command, TransactionReceipt};
use serde_json::json;
use std::io::{self, IsTerminal};
use std::sync::mpsc::{self, RecvTimeoutError};
use std::time::Duration;

// ---------------------------------------------------------------------------
// host-apo：不打开 WASAPI 流，只持有共享控制块并以组件实际回写生成回执
// ---------------------------------------------------------------------------

fn reader_apo(sender: mpsc::SyncSender<Result<Rpc>>) {
    let mut input = io::stdin().lock();
    loop {
        match next_line(&mut input) {
            Ok(Some(request)) => {
                let closing = matches!(request, Rpc::Close { .. });
                if sender.try_send(Ok(request)).is_err() {
                    break;
                }
                if closing {
                    return;
                }
            }
            Ok(None) => break,
            Err(reason) => {
                let _ = sender.try_send(Err(reason));
                break;
            }
        }
    }
}

fn apo_reject(id: u32, reason: Fault, host: &mut ApoHost) -> Result<()> {
    reply(
        id,
        json!({"status":"rejected", "reasonCode":reason, "revision":host.revision()}),
    )
}

fn process_apo(devices: &Devices, host: &mut ApoHost) -> Result<()> {
    let enabled = host.enabled();
    emit(&json!({"event":"ready", "snapshot":host.snapshot_json(), "enabled":enabled}))?;
    let (tx, rx) = mpsc::sync_channel(32);
    std::thread::spawn(move || reader_apo(tx));
    loop {
        if let Some(receipt) = host.poll()? {
            emit(&json!({"event":"applied", "receipt":receipt}))?;
        }
        let rpc = match rx.recv_timeout(Duration::from_millis(2)) {
            Ok(r) => r?,
            Err(RecvTimeoutError::Timeout) => continue,
            Err(RecvTimeoutError::Disconnected) => {
                host.shutdown();
                return Ok(());
            }
        };
        match rpc {
            Rpc::Close { id } => {
                let frame = host.shutdown();
                reply(id, json!({"state":"idle", "frame":frame.to_string()}))?;
                return Ok(());
            }
            Rpc::Snapshot { id } => reply(id, host.snapshot_json())?,
            Rpc::Devices { id } => match devices.list(false) {
                Ok(endpoints) => reply(id, endpoints)?,
                Err(reason) => apo_reject(id, reason, host)?,
            },
            Rpc::Command { id, command } => match serde_json::from_value::<Command>(command)
                .map_err(|_| Fault::InvalidParam)
                .and_then(|validated| host.submit(validated))
            {
                Ok(receipt) => {
                    let applied = matches!(receipt, TransactionReceipt::Applied(_));
                    let mut value = serde_json::to_value(&receipt).map_err(|_| Fault::Internal)?;
                    if applied {
                        value["apo"] = host.observation_json();
                    }
                    reply(id, value)?;
                }
                Err(reason) => apo_reject(id, reason, host)?,
            },
            Rpc::Emergency { id } => match host.emergency_mute() {
                Ok(frame) => reply(
                    id,
                    json!({"status":"applied", "emergency":true, "appliedFrame":frame.to_string(),
                        "epoch":host.epoch(), "revision":host.revision()}),
                )?,
                Err(reason) => apo_reject(id, reason, host)?,
            },
            Rpc::ClearEmergencyMute { id, confirm } => match host.clear_emergency_mute(confirm) {
                Ok(frame) => reply(
                    id,
                    json!({"status":"applied", "cleared":true, "emergency":false,
                        "appliedFrame":frame.to_string(), "epoch":host.epoch(),
                        "revision":host.revision()}),
                )?,
                Err(reason) => apo_reject(id, reason, host)?,
            },
            Rpc::Record { id, .. }
            | Rpc::PrepareMedia { id, .. }
            | Rpc::DiscardMedia { id, .. }
            | Rpc::Media { id, .. } => apo_reject(id, Fault::Unsupported, host)?,
        }
    }
}

pub fn serve_apo(devices: &Devices, args: &[String]) -> Result<()> {
    if io::stdin().is_terminal() || io::stdout().is_terminal() {
        return Err(Fault::PermissionDenied);
    }
    let (session, requested) = match args {
        [session] => (session.as_str(), None),
        [session, output] => (session.as_str(), Some(output.as_str())),
        _ => return Err(Fault::InvalidParam),
    };
    let endpoint = |s: &str| {
        s.len() == 64
            && s.bytes()
                .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
    };
    if session.len() != 32
        || !session.bytes().all(|c| c.is_ascii_hexdigit())
        || requested.is_some_and(|id| !endpoint(id))
    {
        return Err(Fault::InvalidParam);
    }
    let _instance = Instance::claim()?;
    let selected = devices
        .list(false)?
        .into_iter()
        .find(|d| {
            d.kind == "audiooutput"
                && requested.map_or_else(|| d.roles.contains(&"multimedia"), |id| id == d.id)
        })
        .ok_or(Fault::DeviceLost)?;
    if let Some(reason) = selected.reason_code {
        return Err(reason);
    }
    let mut host = ApoHost::open(session, &selected.id)?;
    process_apo(devices, &mut host)
}
