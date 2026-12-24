//! 解码预热不阻塞宿主。只有同一请求再次通过本机权限检查后才能发布到音频线程。
use super::{emit, reject, reply, snapshot, Fault, Recorder, Resident, Result};
use audiolens_engine::media::Action;
use serde::Deserialize;
use serde_json::{json, Value};
use std::path::PathBuf;
use std::time::{Duration, Instant};

#[derive(Deserialize, Debug, PartialEq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Request {
    version: u32,
    session_id: String,
    epoch: u32,
    base_revision: u64,
    request_id: String,
    operation: String,
    args: Value,
}

impl Request {
    fn action(&self) -> Result<Action> {
        let bad = Fault::InvalidParam;
        if self.version != 1
            || !(1..=80).contains(&self.request_id.len())
            || !self
                .request_id
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || b"-_".contains(&b))
        {
            return Err(bad);
        }
        let args = self.args.as_object().ok_or(bad)?;
        if args
            .get("playbackVersion")
            .and_then(Value::as_u64)
            .is_none_or(|v| v >= (1 << 53) - 1)
        {
            return Err(bad);
        }
        match (self.operation.as_str(), args.len()) {
            ("loadMedia", 2) => match self.args["source"].as_str() {
                Some("demo") => Ok(Action::Load { demo: true }),
                Some("file") => Ok(Action::Load { demo: false }),
                _ => Err(bad),
            },
            ("pauseMedia", 1) => Ok(Action::Pause),
            ("playMedia", 1) => Ok(Action::Play),
            ("unloadMedia", 1) => Ok(Action::Unload),
            ("loopMedia", 2) => Ok(Action::Loop(self.args["loop"].as_bool().ok_or(bad)?)),
            ("seekMedia", 2) => {
                let text = self.args["position"].as_str().ok_or(bad)?;
                let value = text.parse::<u64>().map_err(|_| bad)?;
                if text != value.to_string() {
                    return Err(bad);
                }
                Ok(Action::Seek(value))
            }
            _ => Err(bad),
        }
    }

    fn bind(&self, host: &Resident, recorder: &Recorder, session: &str) -> Result<Action> {
        let action = self.action()?;
        let current = host.player.as_ref().ok_or(Fault::Unsupported)?.current();
        if self.session_id != session
            || (host.signals.muted_from().is_some()
                && !matches!(action, Action::Pause | Action::Unload))
        {
            return Err(Fault::PermissionDenied);
        }
        if host.epoch != self.epoch
            || host.console.pending()
            || host.console.revision() != self.base_revision
            || self.args["playbackVersion"].as_u64() != Some(current.version)
            || recorder.changing()
            || (!recorder.off()
                && matches!(
                    action,
                    Action::Load { .. } | Action::Unload | Action::Seek(_)
                ))
        {
            return Err(Fault::RevisionConflict);
        }
        Ok(action)
    }
}

struct Staged {
    request: Request,
    waiting: Option<u32>,
    start: Instant,
}

#[derive(Default)]
pub(super) struct Transport {
    staged: Option<Staged>,
    applied: Option<(u32, Request)>,
}

impl Transport {
    pub(super) fn committing(&self) -> bool {
        self.applied.is_some()
    }

    pub(super) fn prepare(
        &mut self,
        host: &mut Resident,
        recorder: &Recorder,
        session: &str,
        id: u32,
        data: Value,
        path: Option<String>,
    ) -> Result<()> {
        let request: Request = serde_json::from_value(data).map_err(|_| Fault::InvalidParam)?;
        let action = request.bind(host, recorder, session)?;
        if self.staged.is_some() || self.committing() {
            return Err(Fault::DeviceBusy);
        }
        let path = path.map(PathBuf::from);
        if path.as_ref().is_some_and(|p| !p.is_absolute()) {
            return Err(Fault::PermissionDenied);
        }
        host.player
            .as_mut()
            .ok_or(Fault::Unsupported)?
            .prepare(action, path)?;
        self.staged = Some(Staged {
            request,
            waiting: Some(id),
            start: Instant::now(),
        });
        Ok(())
    }

    pub(super) fn discard(&mut self, host: &mut Resident, request: &str) -> Result<()> {
        if self
            .staged
            .as_ref()
            .is_some_and(|s| s.request.request_id == request)
        {
            if let Some(id) = self.staged.take().and_then(|s| s.waiting) {
                reject(id, Fault::PermissionDenied, host)?;
            }
            if let Some(player) = &mut host.player {
                player.discard();
            }
        }
        Ok(())
    }

    pub(super) fn submit(
        &mut self,
        host: &mut Resident,
        recorder: &Recorder,
        session: &str,
        id: u32,
        data: Value,
    ) -> Result<()> {
        let request: Request = serde_json::from_value(data).map_err(|_| Fault::InvalidParam)?;
        let action = request.bind(host, recorder, session)?;
        if self.committing()
            || self
                .staged
                .as_ref()
                .is_some_and(|s| s.request != request || s.waiting.is_some())
        {
            return Err(Fault::RevisionConflict);
        }
        host.player
            .as_mut()
            .ok_or(Fault::Unsupported)?
            .submit(action)?;
        self.staged = None;
        self.applied = Some((id, request));
        Ok(())
    }

    pub(super) fn poll(
        &mut self,
        host: &mut Resident,
        session: &str,
        recorder: &Recorder,
    ) -> Result<()> {
        let Some(player) = &mut host.player else {
            return Ok(());
        };
        let previous = player.current();
        let suppressed = player.suppressed();
        let outcome = player.poll();
        let changed = player.current().changed(previous);
        if let Some(staged) = &mut self.staged {
            let result = if staged.start.elapsed() >= Duration::from_secs(85) {
                Err(Fault::Timeout)
            } else if staged.waiting.is_some() {
                player.prepared()
            } else {
                Ok(false)
            };
            match result {
                Ok(true) => {
                    let id = staged.waiting.take().ok_or(Fault::Internal)?;
                    reply(
                        id,
                        json!({"status":"prepared","requestId":staged.request.request_id}),
                    )?;
                }
                Ok(false) => (),
                Err(e) => {
                    player.discard();
                    if let Some(id) = self.staged.take().and_then(|s| s.waiting) {
                        reject(id, e, host)?;
                    }
                }
            }
        }
        // 先发同一版本的权威快照，再回送实际生效边界，避免控制窗口猜测进度。
        if changed {
            emit(&json!({"event":"playback","snapshot":snapshot(host, session, recorder)}))?;
        }
        match outcome {
            Ok(None) => Ok(()),
            Ok(Some(p)) => {
                let (id, req) = self.applied.take().ok_or(Fault::Internal)?;
                reply(
                    id,
                    json!({"status":"applied", "requestId":req.request_id, "epoch":req.epoch,
                    "revision":req.base_revision, "appliedFrame":p.applied.to_string(),
                    "effectiveValues":{"playback":p.payload(suppressed)}}),
                )
            }
            Err(reason) => {
                let (id, _) = self.applied.take().ok_or(reason)?;
                reject(id, reason, host)
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reject_path_unknown_operation_and_inexact_frame() {
        let mut body = json!({"requestId":"m-1","epoch":1,"version":1,"baseRevision":0,"sessionId":"s1",
            "operation":"seekMedia","args":{"playbackVersion":0,"position":"9007199254740993"}});
        let parse = |v| {
            serde_json::from_value::<Request>(v)
                .map_err(|_| Fault::InvalidParam)
                .and_then(|r| r.action())
        };
        assert_eq!(parse(body.clone()), Ok(Action::Seek(9007199254740993)));
        for value in [
            json!(123),
            json!("01"),
            json!("+1"),
            json!("18446744073709551616"),
        ] {
            body["args"]["position"] = value;
            assert_eq!(parse(body.clone()), Err(Fault::InvalidParam));
        }
        body["args"] = json!({"playbackVersion":0,"source":"file"});
        body["operation"] = json!("other");
        assert_eq!(parse(body.clone()), Err(Fault::InvalidParam));
        body["operation"] = json!("loadMedia");
        assert_eq!(parse(body.clone()), Ok(Action::Load { demo: false }));
        body["args"]["path"] = json!("file.wav");
        assert_eq!(parse(body), Err(Fault::InvalidParam));
    }
}
