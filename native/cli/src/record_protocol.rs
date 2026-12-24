//! CLI 与启动器共用录制请求和回执校验。授权由宿主处理。
use serde_json::{json, Value};
use std::time::{SystemTime, UNIX_EPOCH};

pub struct Recording {
    pub fields: Value,
    expected: &'static str,
    next_version: u64,
}

fn decimal(value: &Value) -> bool {
    value
        .as_str()
        .is_some_and(|s| s.parse::<u64>().is_ok_and(|n| n.to_string() == s))
}

impl Recording {
    pub fn bind(status: &Value, action: &str, id: Option<&str>) -> Result<Self, &'static str> {
        let s = &status["snapshot"];
        if status["active"] != true {
            return Err("DEVICE_LOST");
        }
        if s["canRecord"] != true {
            return Err("UNSUPPORTED");
        }
        if s["sessionId"].as_str().is_none_or(|v| v.trim().is_empty())
            || !s["epoch"].is_u64()
            || !s["revision"].is_u64()
        {
            return Err("INCOMPLETE_SESSION");
        }
        let next_version = s["recordingVersion"]
            .as_u64()
            .and_then(|n| n.checked_add(1))
            .ok_or("INCOMPLETE_SESSION")?;
        let expected = match (action, s["recording"].as_str()) {
            ("start", Some("off")) | ("resume", Some("paused")) => "active",
            ("pause", Some("active")) => "paused",
            ("stop", Some("active" | "paused")) => "off",
            _ => return Err("REVISION_CONFLICT"),
        };
        let request_id = id.map(str::to_owned).unwrap_or_else(|| {
            let ts = SystemTime::now()
                .duration_since(UNIX_EPOCH)
                .unwrap_or_default()
                .as_nanos();
            format!("record_{}_{ts}", std::process::id())
        });
        Ok(Self {
            fields: json!({"action": action, "requestId": request_id, "sessionId": s["sessionId"],
                "epoch": s["epoch"], "baseRevision": s["revision"], "recordingVersion": s["recordingVersion"]}),
            expected,
            next_version,
        })
    }

    pub fn confirmed(&self, data: &Value) -> bool {
        let values = &data["effectiveValues"];
        // 只接受协议字段，防止额外的路径等宿主私有信息进入 CLI 输出。
        data.as_object().is_some_and(|v| v.len() == 7)
            && data["status"] == "applied"
            && data["requestId"] == self.fields["requestId"]
            && data["epoch"] == self.fields["epoch"]
            && data["revision"] == self.fields["baseRevision"]
            && data["recordingVersion"] == self.next_version
            && decimal(&data["appliedFrame"])
            && values.as_object().is_some_and(|v| v.len() == 3)
            && values["recording"] == self.expected
            && decimal(&values["frames"])
            && values["takeId"]
                .as_str()
                .and_then(|s| s.strip_prefix("take-"))
                .is_some_and(|s| {
                    s.len() == 32
                        && s.bytes()
                            .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
                })
    }
}
