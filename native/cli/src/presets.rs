//! 听音预设与参数字典。数据均来自版本化契约，不在 CLI 内重复硬编码系数。
use crate::error::{CliError, CliResult};
use serde::Deserialize;
use std::collections::BTreeMap;
use std::sync::OnceLock;

const PRESET_JSON: &str = include_str!("../../../contracts/live/presets.v1.json");
const PARAMETER_JSON: &str = include_str!("../../../contracts/live/parameters.v1.json");

#[derive(Debug, Deserialize)]
struct PresetFile {
    presets: BTreeMap<String, Levels>,
}

#[derive(Debug, Deserialize)]
struct Levels {
    light: BTreeMap<String, f64>,
    standard: BTreeMap<String, f64>,
    strong: BTreeMap<String, f64>,
}

#[derive(Debug, Clone, Deserialize, serde::Serialize)]
pub struct ParameterSpec {
    pub id: String,
    pub unit: String,
    pub min: f64,
    pub max: f64,
    pub step: f64,
    pub default: f64,
}

#[derive(Debug, Deserialize)]
struct ParameterFile {
    parameters: Vec<ParameterSpec>,
}

pub const PRESET_NAMES: &[(&str, &str)] = &[
    ("flat", "原声直通"),
    ("pop", "流行"),
    ("electronic", "电子"),
    ("concert", "现场演出"),
    ("vocal", "纯净人声"),
    ("film", "电影"),
    ("night", "深夜"),
    ("lesson", "网课"),
    ("game", "游戏"),
    ("rest", "长时间聆听"),
];

pub fn preset_ids() -> Vec<&'static str> {
    PRESET_NAMES.iter().map(|(id, _)| *id).collect()
}

pub fn resolve_preset(input: &str) -> CliResult<&'static str> {
    let text = input.trim();
    if let Some((id, _)) = PRESET_NAMES
        .iter()
        .find(|(id, name)| *id == text || *name == text)
    {
        return Ok(*id);
    }
    Err(CliError::new(
        "INVALID_PARAM",
        format!(
            "未知听音预设：{input}。可用预设：{}",
            preset_ids().join("、")
        ),
    ))
}

pub fn preset_name(id: &str) -> &'static str {
    PRESET_NAMES
        .iter()
        .find(|(key, _)| *key == id)
        .map(|(_, name)| *name)
        .unwrap_or("未知预设")
}

/// Live 强度直接选择契约中对应的整组系数。
pub fn strength(input: Option<&str>) -> CliResult<&'static str> {
    match input.unwrap_or("standard") {
        "light" | "轻" => Ok("light"),
        "standard" | "标准" => Ok("standard"),
        "strong" | "强" => Ok("strong"),
        other => Err(CliError::new(
            "INVALID_PARAM",
            format!("未知强度：{other}（light、standard 或 strong）"),
        )),
    }
}

pub fn preset_patch(id: &str, level: &str) -> CliResult<BTreeMap<String, f64>> {
    static FILE: OnceLock<Result<PresetFile, String>> = OnceLock::new();
    let file = FILE
        .get_or_init(|| serde_json::from_str(PRESET_JSON).map_err(|e| format!("预设契约损坏：{e}")))
        .as_ref()
        .map_err(|e| CliError::new("INTERNAL", e.clone()))?;
    let levels = file
        .presets
        .get(id)
        .ok_or_else(|| CliError::new("INVALID_PARAM", format!("预设不存在：{id}")))?;
    Ok(match level {
        "light" => levels.light.clone(),
        "strong" => levels.strong.clone(),
        "standard" => levels.standard.clone(),
        _ => return Err(CliError::new("INVALID_PARAM", "未知预设强度")),
    })
}

fn parameters() -> CliResult<&'static BTreeMap<String, ParameterSpec>> {
    static DICT: OnceLock<Result<BTreeMap<String, ParameterSpec>, String>> = OnceLock::new();
    let map = DICT
        .get_or_init(|| {
            let file: ParameterFile =
                serde_json::from_str(PARAMETER_JSON).map_err(|e| format!("参数字典损坏：{e}"))?;
            Ok(file
                .parameters
                .into_iter()
                .map(|p| (p.id.clone(), p))
                .collect())
        })
        .as_ref()
        .map_err(|e| CliError::new("INTERNAL", e.clone()))?;
    Ok(map)
}

pub fn parameter(id: &str) -> CliResult<&'static ParameterSpec> {
    parameters()?
        .get(id)
        .ok_or_else(|| CliError::new("INVALID_PARAM", format!("未知参数：{id}")))
}

pub fn validate_value(id: &str, value: f64) -> CliResult<()> {
    let spec = parameter(id)?;
    if !value.is_finite() || value < spec.min || value > spec.max {
        return Err(CliError::new(
            "INVALID_PARAM",
            format!(
                "参数 {id} 超出范围 {} 至 {}，实际 {value}",
                spec.min, spec.max
            ),
        ));
    }
    let ticks = (value / spec.step).round();
    if (ticks * spec.step - value).abs() > 1e-6 {
        return Err(CliError::new(
            "INVALID_PARAM",
            format!("参数 {id} 必须按步长 {} 取值，实际 {value}", spec.step),
        ));
    }
    Ok(())
}

pub fn check_value(
    id: &str,
    value: f64,
    rate: Option<f64>,
    capability: Option<&serde_json::Value>,
) -> CliResult<()> {
    validate_value(id, value)?;
    if id.ends_with(".hz") {
        if let Some(rate) = rate {
            let upper = 20000.0_f64.min(0.45 * rate);
            if value > upper + 1e-9 {
                return Err(CliError::new(
                    "INVALID_PARAM",
                    format!("参数 {id} 超过当前采样率上限 {upper} Hz"),
                ));
            }
        }
    }
    if let Some(cap) = capability {
        if cap.get("supported").and_then(serde_json::Value::as_bool) != Some(true) {
            return Err(CliError::new(
                "UNSUPPORTED",
                format!("当前引擎不支持参数 {id}"),
            ));
        }
        if let Some(range) = cap.get("range").and_then(serde_json::Value::as_array) {
            if let (Some(min), Some(max)) = (
                range.first().and_then(serde_json::Value::as_f64),
                range.get(1).and_then(serde_json::Value::as_f64),
            ) {
                if value < min - 1e-9 || value > max + 1e-9 {
                    return Err(CliError::new(
                        "INVALID_PARAM",
                        format!("参数 {id} 超出引擎允许范围 {min} 至 {max}"),
                    ));
                }
            }
        }
    }
    Ok(())
}
