use crate::args::Options;
use crate::error::{from_code, CliError, CliResult};
use crate::ipc::{frame, incomplete, IpcClient};
use crate::presets;
use serde_json::{json, Value};
use std::collections::BTreeMap;
use std::time::{SystemTime, UNIX_EPOCH};

pub type Patch = BTreeMap<String, f64>;

pub fn snapshot(client: &mut IpcClient, opts: &Options) -> CliResult<Value> {
    let mut status = client.call("status", json!({}))?;
    if status["active"] != true {
        return Err(from_code("DEVICE_LOST", None));
    }
    let s = status["snapshot"].take();
    if !s["params"].is_object()
        || !s["channelId"].is_string()
        || !s["sessionId"].is_string()
        || !["epoch", "sequence", "revision", "rate"]
            .iter()
            .all(|k| s[*k].is_u64())
    {
        return Err(incomplete());
    }
    if opts
        .channel
        .as_ref()
        .is_some_and(|id| s["channelId"] != id.as_str())
    {
        return Err(CliError::new("INVALID_PARAM", "目标通道与当前通道不符"));
    }
    Ok(s)
}

fn values(receipt: &Value, s: &Value) -> CliResult<Patch> {
    let patch: Patch =
        serde_json::from_value(receipt["effectiveValues"].clone()).map_err(|_| incomplete())?;
    if patch.is_empty() || patch.len() > 256 {
        return Err(incomplete());
    }
    for (k, v) in &patch {
        if !s["params"][k].is_number() {
            return Err(incomplete());
        }
        presets::check_value(k, *v, s["rate"].as_f64(), None).map_err(|_| incomplete())?;
    }
    Ok(patch)
}

// accepted 只表示入队。重放事件必须与提交时的会话版本、请求和实际参数一致。
fn confirm(
    client: &mut IpcClient,
    s: &Value,
    receipt: Value,
    mut expected: Option<Patch>,
) -> CliResult<Value> {
    let id = receipt["requestId"].as_str().ok_or_else(incomplete)?;
    if id.is_empty()
        || id.len() > 80
        || !id
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b"_-".contains(&b))
        || receipt["epoch"] != s["epoch"]
    {
        return Err(incomplete());
    }
    let revision = s["revision"]
        .as_u64()
        .and_then(|n| n.checked_add(1))
        .ok_or_else(incomplete)?;
    let mut applied = receipt.clone();
    if receipt["status"] == "accepted" {
        if receipt["baseRevision"] != s["revision"] {
            return Err(incomplete());
        }
        if receipt.get("effectiveValues").is_some() {
            let accepted = values(&receipt, s)?;
            if expected.as_ref().is_some_and(|p| p != &accepted) {
                return Err(incomplete());
            }
            expected = Some(accepted);
        }
        client.stream(
            s["sequence"].as_u64().ok_or_else(incomplete)?,
            None,
            |event| {
                if event["epoch"] != s["epoch"] {
                    return Err(from_code("REVISION_CONFLICT", None));
                }
                let payload = &event["payload"];
                if payload["requestId"] != id {
                    return Ok(false);
                }
                if event["kind"] == "error" || event["kind"] == "rejected" {
                    return Err(from_code(
                        payload["reasonCode"]
                            .as_str()
                            .unwrap_or("INCOMPLETE_SESSION"),
                        None,
                    ));
                }
                if event["kind"] != "applied" {
                    return Ok(false);
                }
                if event["frame"] != payload["appliedFrame"]
                    || event["revision"] != payload["revision"]
                {
                    return Err(incomplete());
                }
                applied = payload.clone();
                Ok(true)
            },
        )?;
    }
    if applied["status"] != "applied"
        || applied["requestId"] != id
        || applied["epoch"] != s["epoch"]
        || applied["revision"] != revision
    {
        return Err(incomplete());
    }
    let applied_frame = frame(&applied["appliedFrame"])?;
    if let Some(start) = s.get("frame") {
        if applied_frame < frame(start)? {
            return Err(incomplete());
        }
    }
    let actual = values(&applied, s)?;
    if expected.is_some_and(|p| p != actual) {
        return Err(incomplete());
    }
    Ok(applied)
}

// 冲突后只刷新版本提示，不把旧编辑重新套到新快照上。
fn submit(client: &mut IpcClient, op: &str, fields: Value) -> CliResult<Value> {
    client.call(op, fields).map_err(|mut error| {
        if error.code == "REVISION_CONFLICT" {
            if let Ok(current) = client.call("status", json!({})) {
                let s = &current["snapshot"];
                if let (Some(epoch), Some(revision)) = (s["epoch"].as_u64(), s["revision"].as_u64())
                {
                    error.message = format!(
                        "事务冲突或无可用历史，当前 epoch={epoch}，revision={revision}，请核对状态"
                    );
                }
            }
        }
        error
    })
}

pub fn history(client: &mut IpcClient, opts: &Options, op: &str) -> CliResult<Value> {
    let s = snapshot(client, opts)?;
    let receipt = submit(
        client,
        op,
        json!({"sessionId":s["sessionId"],"epoch":s["epoch"],"baseRevision":s["revision"]}),
    )?;
    confirm(client, &s, receipt, None)
}

pub fn apply(
    client: &mut IpcClient,
    opts: &Options,
    s: &Value,
    patch: Patch,
    preset: bool,
) -> CliResult<Value> {
    let caps = client.call("capabilities", json!({}))?;
    let mut skipped = Vec::new();
    let mut expected = Patch::new();
    for (k, v) in patch {
        let cap = &caps[&k];
        if cap["supported"] != true || !s["params"][&k].is_number() {
            if !preset {
                return Err(from_code("UNSUPPORTED", Some(&k)));
            }
            skipped.push(k);
            continue;
        }
        presets::check_value(&k, v, s["rate"].as_f64(), Some(cap))?;
        if !preset || s["params"][&k].as_f64() != Some(v) {
            expected.insert(k, v);
        }
    }
    if expected.is_empty() || expected.len() > 256 {
        return Err(CliError::new(
            "INVALID_PARAM",
            "无可应用的改动或编辑数量超过 256",
        ));
    }
    let id = opts.request_id.clone().unwrap_or_else(|| {
        let ts = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap_or_default()
            .as_nanos();
        format!("cli_{}_{ts}", std::process::id())
    });
    let edits: Vec<_> = expected
        .iter()
        .map(|(param, value)| json!({"channelId":s["channelId"],"param":param,"value":value}))
        .collect();
    let command = json!({"version":1,"operation":"applyTransaction","sessionId":s["sessionId"],"epoch":s["epoch"],
        "baseRevision":s["revision"],"requestId":id,"args":{"edits":edits}});
    let receipt = submit(client, "command", json!({"command":command}))?;
    if receipt["requestId"] != id {
        return Err(incomplete());
    }
    let mut result = confirm(client, s, receipt, Some(expected))?;
    if preset {
        result["skippedUnsupported"] = json!(skipped);
    }
    Ok(result)
}
