//! 父进程核准后才会调用。目录来自受信任的启动环境，不接收控制客户端给出的系统路径。
use super::{emit, reject, reply, snapshot, Fault, Resident, Result};
use audiolens_engine::record_queue::Action::{self, *};
use serde::Deserialize;
use serde_json::{json, Value};
use std::path::PathBuf;

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Request {
    version: u32,
    session_id: String,
    epoch: u32,
    base_revision: u64,
    recording_version: u64,
    request_id: String,
    operation: Action,
    take_id: String,
}

impl Request {
    fn validate(&self, session: &str, epoch: u32, revision: u64, version: u64) -> Result<()> {
        if self.version != 1
            || !(1..=80).contains(&self.request_id.len())
            || !self
                .request_id
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || b"-_".contains(&b))
            || !self.take_id.strip_prefix("take-").is_some_and(|key| {
                key.len() == 32
                    && key
                        .bytes()
                        .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
            })
        {
            return Err(Fault::InvalidParam);
        }
        if self.session_id != session {
            return Err(Fault::PermissionDenied);
        }
        if self.epoch != epoch
            || self.base_revision != revision
            || self.recording_version != version
            || version >= (1 << 53) - 1
        {
            return Err(Fault::RevisionConflict);
        }
        Ok(())
    }
}

pub(super) struct Recorder {
    root: Option<PathBuf>,
    pending: Option<(u32, Request)>,
    take: Option<String>,
    state: &'static str,
    version: u64,
    failure: Option<Fault>,
    start: u64,
    applied: u64,
    count: u64,
}

impl Recorder {
    pub(super) fn new() -> Self {
        Self {
            root: std::env::var_os("AUDIOLENS_TAKES")
                .map(PathBuf::from)
                .filter(|p| p.is_absolute()),
            pending: None,
            take: None,
            state: "off",
            version: 0,
            failure: None,
            start: 0,
            applied: 0,
            count: 0,
        }
    }
    pub(super) fn changing(&self) -> bool {
        self.pending.is_some() && self.state != "finalizing"
    }
    pub(super) fn off(&self) -> bool {
        self.state == "off" && self.pending.is_none()
    }
    pub(super) fn tapping(&self) -> bool {
        matches!(self.state, "active" | "paused")
    }
    pub(super) fn append(&self, snapshot: &mut Value, host: &Resident) {
        let info = self.take.as_ref().map(|id| {
            let m = host.deck.meter();
            // 回调可先于下一次 poll 完成；心跳不得把新边界配上旧录制状态。
            let frames = if self.state == "active" { m.frames } else { self.count };
            json!({"id":id,"frames":frames.to_string(),"startFrame":self.start.to_string(),
                "appliedFrame":self.applied.to_string(),"queueFrames":m.queued,"capacityFrames":m.capacity,
                "highWaterFrames":m.peak,"failure":self.failure})
        });
        snapshot["recording"] = json!(self.state);
        snapshot["recordingVersion"] = json!(self.version);
        snapshot["recordingInfo"] = json!(info);
        snapshot["canRecord"] = json!(self.root.is_some());
        snapshot["recordFreeBytes"] = Value::Null;
    }
    pub(super) fn publish(&self, host: &Resident, session: &str) -> Result<()> {
        emit(&json!({"event":"recording","snapshot":snapshot(host,session,self)}))
    }
    pub(super) fn submit(
        &mut self,
        id: u32,
        value: Value,
        host: &mut Resident,
        session: &str,
    ) -> Result<()> {
        let request: Request = serde_json::from_value(value).map_err(|_| Fault::InvalidParam)?;
        let root = self.root.as_deref().ok_or(Fault::ApprovalRequired)?;
        request.validate(session, host.epoch, host.console.revision(), self.version)?;
        if self.pending.is_some() || host.console.pending() || self.failure.is_some() {
            return Err(Fault::RevisionConflict);
        }
        if matches!(request.operation, StartRecording | ResumeRecording)
            && host.signals.muted_from().is_some()
        {
            return Err(Fault::PermissionDenied);
        }
        match request.operation {
            StartRecording if self.state == "off" => {
                let capture = host.input.as_ref().map(|input| &input.current);
                let mut graph = json!({"engine":"audiolens-native-v1","version":1,"epoch":host.epoch,
                    "revision":host.console.revision(),"params":host.console.values(),
                    "mode":if capture.is_some(){"monitor"}else{"silence"},
                    "input":capture,"output":host.output().current,"queueSlots":host.deck.meter().capacity,
                    "buses":["program","monitor","record"],"latencyFrames":audiolens_engine::mixer::LATENCY_FRAMES});
                if let Some(route) = &host.route {
                    graph["mode"] = json!("loopback");
                    graph["raw1"] = json!("wasapi-render-loopback");
                    graph["outputSuppressed"] = json!(route.suppressed());
                    graph["microphoneInMix"] = json!(route.mic.is_some());
                    graph["micGainDb"] = json!(route.mic_gain_db);
                }
                if let Some(player) = &host.player {
                    let p = player.current();
                    if !p.empty() {
                        graph["mode"] = json!("playback");
                        graph["playback"] = p.payload(player.suppressed());
                        graph["raw1"] = json!("decoded-stereo-graph-rate-before-effects");
                    }
                }
                host.deck.start(root, &request.take_id, host.epoch, graph)?;
                self.take = Some(request.take_id.clone());
                self.state = "arming";
                self.start = 0;
                self.applied = 0;
                self.count = 0;
            }
            PauseRecording | ResumeRecording | StopRecording
                if self.take.as_ref() == Some(&request.take_id) && self.tapping() =>
            {
                host.deck.request(request.operation)?;
                if request.operation == StopRecording {
                    self.state = "finalizing";
                    self.count = host.deck.meter().frames;
                }
            }
            _ => return Err(Fault::RevisionConflict),
        }
        self.pending = Some((id, request));
        Ok(())
    }
    pub(super) fn poll(&mut self, host: &mut Resident, session: &str) -> Result<()> {
        let action = match host.deck.poll() {
            Ok(None) => return Ok(()),
            Ok(Some(action)) => action,
            Err(reason) => {
                self.state = "recoverable";
                self.count = host.deck.meter().frames;
                self.failure = Some(reason);
                self.version += 1;
                self.publish(host, session)?;
                if let Some((id, _)) = self.pending.take() {
                    reject(id, reason, host)?;
                }
                return Ok(());
            }
        };
        let (id, request) = self.pending.take().ok_or(Fault::Internal)?;
        if action != request.operation {
            return Err(Fault::Internal);
        }
        self.state = match action {
            StartRecording | ResumeRecording => "active",
            PauseRecording => "paused",
            StopRecording => "off",
        };
        let meter = host.deck.meter();
        self.start = meter.start;
        self.applied = meter.applied;
        self.count = meter.applied_frames;
        self.version += 1;
        self.publish(host, session)?;
        reply(
            id,
            json!({"status":"applied","requestId":request.request_id,"epoch":host.epoch,
            "revision":request.base_revision,"recordingVersion":self.version,"appliedFrame":meter.applied.to_string(),
            "effectiveValues":{"recording":self.state,"takeId":request.take_id,"frames":meter.applied_frames.to_string()}}),
        )
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn bind_version_and_exclude_file_names() {
        let request = json!({"requestId":"r-1","epoch":3,"version":1,"baseRevision":4,"recordingVersion":2,
            "operation":"startRecording","sessionId":"s1","takeId":"take-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"});
        let req: Request = serde_json::from_value(request.clone()).unwrap();
        assert!(req.validate("s1", 3, 4, 2).is_ok());
        assert_eq!(req.validate("s2", 3, 4, 2), Err(Fault::PermissionDenied));
        for (e, r, v) in [(2, 4, 2), (3, 3, 2), (3, 4, 1)] {
            assert_eq!(req.validate("s1", e, r, v), Err(Fault::RevisionConflict));
        }
        for (key, bad) in [
            ("version", json!(2)),
            ("requestId", json!("!")),
            ("takeId", json!("take-../escape")),
        ] {
            let mut row = request.clone();
            row[key] = bad;
            let req: Request = serde_json::from_value(row).unwrap();
            assert_eq!(req.validate("s1", 3, 4, 2), Err(Fault::InvalidParam));
        }
        for key in ["path", "challenge", "token"] {
            let mut row = request.clone();
            row[key] = json!("private");
            assert!(serde_json::from_value::<Request>(row).is_err());
        }
    }
}
