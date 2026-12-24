//! 命令实现：只通过本机 IPC 读写状态，不直接改音频对象，不绕过审批。
use crate::args::Options;
use crate::error::{from_code, CliError, CliResult};
use crate::ipc::{frame, incomplete, IpcClient};
use crate::presets;
use crate::transaction::{apply, history, snapshot, Patch};
use serde_json::{json, Value};
use std::io::{Read, Write};
use std::time::Duration;

fn usage() -> CliError {
    CliError::new("INVALID_PARAM", "命令或参数无效，请用 --help 查看用法")
}

fn param(client: &mut IpcClient, o: &Options) -> CliResult<Value> {
    let id = o.arg(0).ok_or_else(usage)?;
    let spec = presets::parameter(id)?;
    match o.args().len() {
        1 => {
            let s = snapshot(client, o)?;
            let value = s["params"][id]
                .as_f64()
                .ok_or_else(|| from_code("UNSUPPORTED", None))?;
            Ok(json!({"id":id,"value":value,"spec":spec}))
        }
        2 => {
            let value = o.args()[1].parse().map_err(|_| usage())?;
            presets::validate_value(id, value)?;
            let s = snapshot(client, o)?;
            apply(client, o, &s, Patch::from([(id.to_owned(), value)]), false)
        }
        _ => Err(usage()),
    }
}

fn preset(client: &mut IpcClient, o: &Options) -> CliResult<Value> {
    let action = o.arg(0).unwrap_or("list");
    if action == "list" {
        if o.args().len() > 1 || o.strength.is_some() {
            return Err(usage());
        }
        let list: Vec<_> = presets::PRESET_NAMES
            .iter()
            .map(|(id, name)| json!({"id":id,"name":name}))
            .collect();
        return Ok(json!({"presets":list}));
    }
    let index = usize::from(matches!(action, "show" | "apply"));
    if o.args().len() > index + 2 || (o.arg(index + 1).is_some() && o.strength.is_some()) {
        return Err(usage());
    }
    let id = presets::resolve_preset(o.arg(index).ok_or_else(usage)?)?;
    let level = presets::strength(o.arg(index + 1).or(o.strength.as_deref()))?;
    let patch = presets::preset_patch(id, level)?;
    let name = presets::preset_name(id);
    if action == "show" {
        return Ok(json!({"id":id,"name":name,"strength":level,"patch":patch}));
    }
    let s = snapshot(client, o)?;
    let mut data = apply(client, o, &s, patch, true)?;
    data["preset"] = json!(id);
    data["presetName"] = json!(name);
    data["strength"] = json!(level);
    Ok(data)
}

fn scene(client: &mut IpcClient, o: &Options) -> CliResult<Value> {
    let action = o.arg(0).unwrap_or("show");
    if action == "apply" && o.args().len() == 2 {
        let file = std::fs::File::open(&o.args()[1])
            .map_err(|_| CliError::new("INVALID_PARAM", "无法打开场景"))?;
        let mut text = String::new();
        file.take(1048577)
            .read_to_string(&mut text)
            .map_err(|_| usage())?;
        if text.len() > 1048576 {
            return Err(usage());
        }
        let scene: Value = serde_json::from_str(&text).map_err(|_| usage())?;
        if scene["version"] != 1 || !scene["channelId"].is_string() {
            return Err(usage());
        }
        let patch: Patch = serde_json::from_value(scene["params"].clone()).map_err(|_| usage())?;
        for (k, v) in &patch {
            presets::validate_value(k, *v)?;
        }
        let s = snapshot(client, o)?;
        if scene["channelId"] != s["channelId"] {
            return Err(usage());
        }
        return apply(client, o, &s, patch, false);
    }
    if !matches!(
        (action, o.args().len()),
        ("show", 0 | 1) | ("export" | "save", 2)
    ) {
        return Err(usage());
    }
    let s = snapshot(client, o)?;
    let scene = json!({"version":1,"sessionId":s["sessionId"],"epoch":s["epoch"],"revision":s["revision"],"channelId":s["channelId"],"params":s["params"]});
    let Some(path) = o.arg(1) else {
        return Ok(scene);
    };
    let mut file = std::fs::File::create_new(path).map_err(|_| {
        CliError::new(
            "INVALID_PARAM",
            "无法新建场景，请检查路径并避免覆盖已有文件",
        )
    })?;
    let text = format!("{scene:#}\n");
    file.write_all(text.as_bytes())
        .map_err(|_| from_code("WRITE_STALL", None))?;
    Ok(json!({"status":"exported","path":path,"bytes":text.len(),"scene":scene}))
}

pub fn run(o: &Options) -> CliResult<Option<Value>> {
    let mut c = IpcClient::new(o);
    let action = o.arg(0).unwrap_or("status");
    let count = o.args().len();
    let data = match o.command().unwrap_or_default() {
        op @ ("capabilities" | "devices" | "status" | "diagnose") if count == 0 => {
            c.call(op, json!({}))?
        }
        "param" => param(&mut c, o)?,
        "preset" => preset(&mut c, o)?,
        "scene" => scene(&mut c, o)?,
        op @ ("undo" | "redo") if count == 0 => history(&mut c, o, op)?,
        "route" if action == "check" && count == 1 => c.call("route", json!({"action":"check"}))?,
        "route" if count <= 1 && matches!(action, "status" | "show") => {
            c.call("status", json!({}))?
        }
        "record" if count <= 1 && action == "status" => {
            c.call("record", json!({"action":"status"}))?
        }
        "route" if matches!((action, count), ("set", 2) | ("restore", 1)) => {
            return Err(from_code(
                "APPROVAL_REQUIRED",
                Some("请在本机界面确认路由目标"),
            ))
        }
        "record" if count == 1 && matches!(action, "start" | "stop" | "pause" | "resume") => {
            if !o.request_approval || o.retries != 0 {
                return Err(from_code(
                    "APPROVAL_REQUIRED",
                    Some("请使用 --request-approval，不可使用 --confirm-local 或自动重试"),
                ));
            }
            let deadline = std::time::Instant::now() + o.timeout();
            let status = c.call_until("status", json!({}), deadline)?;
            let request =
                crate::record_protocol::Recording::bind(&status, action, o.request_id.as_deref())
                    .map_err(|code| from_code(code, None))?;
            let data = c.call_until("record", request.fields.clone(), deadline)?;
            if !request.confirmed(&data) {
                return Err(incomplete());
            }
            data
        }
        "mute" if count <= 1 => match o.arg(0).unwrap_or("on") {
            "status" => {
                let s = snapshot(&mut c, o)?;
                json!({"emergency":s["emergency"],"state":s["state"]})
            }
            "off" => {
                return Err(from_code(
                    "PERMISSION_DENIED",
                    Some("请在本机界面解除紧急静音"),
                ))
            }
            "on" => {
                let r = c.call("emergency", json!({}))?;
                if r["status"] != "applied"
                    || r["emergency"] != true
                    || !r["epoch"].is_u64()
                    || !r["revision"].is_u64()
                {
                    return Err(incomplete());
                }
                frame(&r["appliedFrame"])?;
                r
            }
            _ => return Err(usage()),
        },
        "stop" if count == 0 => {
            let r = c.call("stop", json!({}))?;
            if r["exitCode"] != 0 || r["state"] != "idle" {
                return Err(incomplete());
            }
            r
        }
        "watch" if count == 0 => {
            let mut seen = 0;
            c.stream(
                o.after.unwrap_or(0),
                o.seconds.map(Duration::from_secs_f64),
                |event| {
                    crate::emit(&event, true)?;
                    seen += 1;
                    Ok(o.count == Some(seen))
                },
            )?;
            return Ok(None);
        }
        _ => return Err(usage()),
    };
    Ok(Some(data))
}
