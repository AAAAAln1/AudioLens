#[path = "../../../../cli/src/record_protocol.rs"]
mod record_protocol;

use super::{instance, Result};
use record_protocol::Recording;
use serde::Deserialize;
use serde_json::Value;
use std::io::Write;
use std::path::Path;
use std::time::Duration;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Action {
    Status,
    Show,
    Mute,
    StopRecording,
    Stop,
    Quit,
}

impl Action {
    fn op(self) -> &'static str {
        match self {
            Self::Status => "status",
            Self::Show => "hello",
            Self::Mute => "emergency",
            Self::StopRecording => "record",
            Self::Stop => "stop",
            Self::Quit => "quitHost",
        }
    }
}

#[derive(Deserialize)]
struct Reply {
    id: String,
    ok: bool,
    data: Option<Value>,
}

pub const UNKNOWN: &str = "状态未知 · 静音、采集、录制均未确认";

fn playback_summary(playback: &Value) -> String {
    // 只展示已知枚举。输出未被抑制也不能证明物理端点可听。
    let source = match playback["source"].as_str() {
        Some("demo") => "演示音轨",
        Some("file") => "本地文件",
        _ => "来源未知",
    };
    let transport = match playback["state"].as_str() {
        Some("playing") => "播放中",
        Some("paused") => "播放暂停",
        Some("ended") => "播放结束",
        Some("faulted") => "播放故障",
        _ => "播放状态未知",
    };
    let output = match playback["outputSuppressed"].as_bool() {
        Some(true) => "播放输出已抑制",
        Some(false) => "播放输出未抑制",
        None => "播放输出未知",
    };
    format!("{source} · {transport} · {output}")
}

fn summary(s: &Value, pid: u32) -> Result<String> {
    if s["serverPid"] != pid {
        return Err("状态进程不匹配".into());
    }
    let snap = &s["snapshot"];
    if s["active"] == false && s.get("enginePid") == Some(&Value::Null) && snap.is_null() {
        return Ok("原生流未运行 · 静音不适用 · 未采集 · 未录制".into());
    }
    if s["active"] != true || !matches!(s["enginePid"].as_u64(), Some(1..)) {
        return Err("原生流状态未确认".into());
    }
    let state = match snap["state"].as_str() {
        Some("running") => "运行中",
        Some("ready") => "就绪",
        _ => return Err("原生流状态异常".into()),
    };
    // 紧急锁存、通道静音和数字静音源分别显示，不从输出电平推断采集状态。
    let mute = match snap["emergency"].as_bool() {
        Some(true) => "紧急静音",
        Some(false) if snap["params"]["mute"].as_f64() == Some(1.0) => "通道静音",
        Some(false) if snap["mode"] == "silence" => "数字静音",
        Some(false) if snap["params"]["mute"].as_f64() == Some(0.0) => "未静音",
        _ => "静音未知",
    };
    let capture = match (snap["mode"].as_str(), snap.get("inputId")) {
        (Some("monitor"), Some(Value::String(id))) if !id.is_empty() && state == "运行中" => {
            "采集中"
        }
        (Some("silence" | "playback"), Some(Value::Null)) => "未采集",
        _ => "采集未知",
    };
    let recording = match snap["recording"].as_str() {
        Some("off") => "未录制",
        Some("arming") => "准备录制",
        Some("active") => "录制中",
        Some("paused") => "录制暂停",
        Some("finalizing") => "录制收尾中",
        Some("recoverable") => "录制待恢复",
        _ => "录制未知",
    };
    if snap["mode"] == "loopback" {
        let input = snap["inputId"].as_str().filter(|s| !s.trim().is_empty());
        let output = snap["outputId"].as_str().filter(|s| !s.trim().is_empty());
        let running = snap["state"] == "running" && input.is_some();
        let capture = if !running {
            "回环采集未知"
        } else if snap["micId"].as_str().is_some_and(|s| !s.trim().is_empty()) {
            "回环采集中 · 麦克风已开启并混入"
        } else {
            "回环采集中"
        };
        let route = match snap["outputSuppressed"].as_bool() {
            Some(true) if running && input == output => "处理声不输出",
            Some(false) if running && output.is_some() && input != output => "处理声目标为第二端点",
            _ => "处理声输出未知",
        };
        return Ok(format!(
            "{state} · 处理路径{mute} · {capture} · {recording} · {route} · 原声仍由原应用输出"
        ));
    }
    let status = format!("{state} · {mute} · {capture} · {recording}");
    if snap["mode"] == "playback" {
        return Ok(format!(
            "{status} · {}",
            playback_summary(&snap["playback"])
        ));
    }
    Ok(status)
}

fn reply_data(action: Action, line: &[u8]) -> Result<Value> {
    let reply: Reply = serde_json::from_slice(line)?;
    if !reply.ok || reply.id != action.op() {
        return Err("宿主拒绝或回执不匹配".into());
    }
    reply.data.ok_or_else(|| "缺少操作回执".into())
}

fn decode(action: Action, pid: u32, line: &[u8]) -> Result<String> {
    let data = reply_data(action, line)?;
    match action {
        Action::Status => summary(&data, pid),
        Action::Mute if data["status"] == "applied" && data["emergency"] == true => {
            Ok("紧急静音已生效".into())
        }
        Action::Stop | Action::Quit if data["state"] == "idle" && data["exitCode"] == 0 => {
            Ok(if action == Action::Quit {
                "等待宿主退出"
            } else {
                "原生流已停止"
            }
            .into())
        }
        _ => Err("未确认操作生效".into()),
    }
}

pub fn request(root: &Path, name: &str, pid: u32, action: Action) -> Result<String> {
    let mut pipe = instance::checked(root, name, pid)?;
    if action == Action::Show {
        return instance::hello(pipe, root);
    }
    if action == Action::StopRecording {
        writeln!(pipe, r#"{{"id":"status","op":"status"}}"#)?;
        let line = instance::read_line(&mut pipe, 262144, Duration::from_millis(900))?;
        drop(pipe);
        let status = reply_data(Action::Status, &line)?;
        summary(&status, pid)?;
        let request = Recording::bind(&status, "stop", None)
            .map_err(|_| "当前会话无法停止录制，请检查录制状态")?;
        let mut fields = request.fields.clone();
        fields["id"] = action.op().into();
        fields["op"] = action.op().into();
        let mut pipe = instance::checked(root, name, pid)?;
        writeln!(pipe, "{fields}")?;
        let line = instance::read_line(&mut pipe, 262144, Duration::from_secs(120))?;
        if !request.confirmed(&reply_data(action, &line)?) {
            return Err("未确认录制停止".into());
        }
        return Ok("录制已停止".into());
    }
    // 每个连接只有一个请求，写操作超时后不自动重发。
    let op = action.op();
    writeln!(pipe, r#"{{"id":"{op}","op":"{op}"}}"#)?;
    let timeout = match action {
        Action::Stop | Action::Quit => Duration::from_secs(10),
        _ => Duration::from_millis(900),
    };
    let line = instance::read_line(&mut pipe, 262144, timeout)?;
    decode(action, pid, &line)
}

#[cfg(test)]
#[path = "control_tests.rs"]
mod tests;
