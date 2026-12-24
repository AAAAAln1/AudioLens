use crate::{Fault, Result, PROTOCOL_VERSION};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use sha2::{Digest, Sha256};
use std::collections::{BTreeMap, VecDeque};

const MAX_EDITS: usize = 256;
const MAX_CACHE: usize = 1024;
const MAX_SAFE: u64 = (1 << 53) - 1;
#[cfg(test)]
mod parity;
mod wire;
const PARAMETERS_JSON: &str = include_str!("../../../contracts/live/parameters.v1.json");

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
#[serde(deny_unknown_fields)]
pub struct Command {
    #[serde(deserialize_with = "wire::version")]
    pub version: u32,
    pub request_id: String,
    pub session_id: String,
    #[serde(deserialize_with = "wire::counter")]
    pub epoch: u64,
    #[serde(deserialize_with = "wire::counter")]
    pub base_revision: u64,
    pub operation: String,
    pub args: CommandArgs,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
#[serde(deny_unknown_fields)]
pub struct CommandArgs {
    pub edits: Vec<Edit>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
#[serde(deny_unknown_fields)]
pub struct Edit {
    pub channel_id: String,
    pub param: String,
    pub value: f64,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct PrepareReceipt {
    #[serde(deserialize_with = "wire::accepted")]
    pub status: String,
    #[serde(deserialize_with = "wire::request_id")]
    pub request_id: String,
    #[serde(deserialize_with = "wire::counter")]
    pub epoch: u64,
    #[serde(deserialize_with = "wire::counter")]
    pub base_revision: u64,
    #[serde(deserialize_with = "wire::values")]
    pub effective_values: BTreeMap<String, f64>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct AppliedReceipt {
    #[serde(deserialize_with = "wire::applied")]
    pub status: String,
    #[serde(deserialize_with = "wire::request_id")]
    pub request_id: String,
    #[serde(deserialize_with = "wire::counter")]
    pub epoch: u64,
    #[serde(deserialize_with = "wire::counter")]
    pub revision: u64,
    #[serde(deserialize_with = "wire::frame")]
    pub applied_frame: String,
    #[serde(deserialize_with = "wire::values")]
    pub effective_values: BTreeMap<String, f64>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
#[serde(deny_unknown_fields)]
pub struct Event {
    #[serde(deserialize_with = "wire::sequence")]
    pub sequence: u64,
    #[serde(deserialize_with = "wire::counter")]
    pub epoch: u64,
    #[serde(deserialize_with = "wire::frame")]
    pub frame: String,
    pub kind: String,
    #[serde(default, deserialize_with = "wire::optional_id")]
    pub request_id: Option<String>,
    #[serde(deserialize_with = "wire::counter")]
    pub revision: u64,
    pub payload: Value,
}

#[derive(Debug, Clone)]
struct Prepared {
    request_id: String,
    epoch: u64,
    effective_values: BTreeMap<String, f64>,
    next_values: BTreeMap<String, f64>,
}

#[derive(Debug, Clone)]
struct Cached {
    command_hash: String,
    receipt: TransactionReceipt,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(untagged)]
pub enum TransactionReceipt {
    Accepted(PrepareReceipt),
    Applied(AppliedReceipt),
}

/// 事务验证器和提交状态。prepare 只校验并排队，音频块边界到达后才会改变状态。
#[derive(Debug, Clone)]
pub struct TransactionStore {
    session_id: String,
    epoch: u64,
    channel_id: String,
    sample_rate: u32,
    revision: u64,
    last_frame: u64,
    values: BTreeMap<String, f64>,
    pending: Option<Prepared>,
    cache: BTreeMap<String, Cached>,
    cache_order: VecDeque<String>,
    next_sequence: u64,
}

impl TransactionStore {
    pub fn new(
        session_id: impl Into<String>,
        epoch: u64,
        values: BTreeMap<String, f64>,
    ) -> Result<Self> {
        Self::with_audio_config(session_id, epoch, "main", 48_000, values)
    }

    pub fn with_audio_config(
        session_id: impl Into<String>,
        epoch: u64,
        channel_id: impl Into<String>,
        sample_rate: u32,
        values: BTreeMap<String, f64>,
    ) -> Result<Self> {
        let session_id = session_id.into();
        let channel_id = channel_id.into();
        if !matches!(sample_rate, 44100 | 48000 | 96000)
            || session_id.is_empty()
            || session_id.chars().count() > 128
            || channel_id.is_empty()
            || channel_id.chars().count() > 80
            || epoch > MAX_SAFE
        {
            return Err(Fault::InvalidParam);
        }
        for (param, value) in &values {
            validate_range(param, *value, sample_rate)?;
        }
        Ok(Self {
            session_id,
            epoch,
            channel_id,
            sample_rate,
            revision: 0,
            last_frame: 0,
            values,
            pending: None,
            cache: BTreeMap::new(),
            cache_order: VecDeque::new(),
            next_sequence: 0,
        })
    }

    pub fn revision(&self) -> u64 {
        self.revision
    }
    pub fn values(&self) -> &BTreeMap<String, f64> {
        &self.values
    }

    pub fn prepare(&mut self, command: Command) -> Result<TransactionReceipt> {
        self.prepare_with(command, |_, _| Ok(()))
    }

    // 拒绝的图或未连接的处理节点不能占用事务槽，也不得写入幂等缓存。
    pub(crate) fn prepare_with(
        &mut self,
        mut command: Command,
        stage: impl FnOnce(&BTreeMap<String, f64>, &BTreeMap<String, f64>) -> Result<()>,
    ) -> Result<TransactionReceipt> {
        if command.version != PROTOCOL_VERSION
            || command.operation != "applyTransaction"
            || !wire::valid_request_id(&command.request_id)
            || !(1..=128).contains(&command.session_id.chars().count())
            || command.epoch > MAX_SAFE
            || command.base_revision > MAX_SAFE
            || !(1..=MAX_EDITS).contains(&command.args.edits.len())
        {
            return Err(Fault::InvalidParam);
        }
        // serde 按结构体字段顺序序列化，另将负零统一为 JSON.stringify 的零。
        for edit in &mut command.args.edits {
            if edit.value == 0.0 {
                edit.value = 0.0;
            }
        }
        let effective_values =
            validate_edits(&command.args.edits, &self.channel_id, self.sample_rate)?;
        let hash = command_hash(&command)?;
        if let Some(cached) = self.cache.get(&command.request_id) {
            if cached.command_hash != hash {
                return Err(Fault::InvalidParam);
            }
            return Ok(cached.receipt.clone());
        }
        if self.pending.is_some()
            || command.session_id != self.session_id
            || command.epoch != self.epoch
            || command.base_revision != self.revision
            || self.revision >= MAX_SAFE
        {
            return Err(Fault::RevisionConflict);
        }

        let mut next_values = self.values.clone();
        next_values.extend(
            effective_values
                .iter()
                .map(|(key, value)| (key.clone(), *value)),
        );
        stage(&next_values, &effective_values)?;
        let receipt = PrepareReceipt {
            status: "accepted".to_string(),
            request_id: command.request_id.clone(),
            epoch: self.epoch,
            base_revision: self.revision,
            effective_values: effective_values.clone(),
        };
        self.pending = Some(Prepared {
            request_id: command.request_id.clone(),
            epoch: self.epoch,
            effective_values,
            next_values,
        });
        self.cache.insert(
            command.request_id.clone(),
            Cached {
                command_hash: hash,
                receipt: TransactionReceipt::Accepted(receipt.clone()),
            },
        );
        self.cache_order.push_back(command.request_id);
        self.evict_cache();
        Ok(TransactionReceipt::Accepted(receipt))
    }

    /// 控制线程消费实时音频线程产生的块边界回执。实时音频线程不得调用此方法。
    /// 该接口只在收到实际块帧后提交已准备事务，因此不会自报已生效。
    pub fn apply_audio_block(&mut self, request_id: &str, frame: u64) -> Result<AppliedReceipt> {
        if let Some(cached) = self.cache.get(request_id) {
            if let TransactionReceipt::Applied(receipt) = &cached.receipt {
                return Ok(receipt.clone());
            }
        }
        if frame < self.last_frame || self.revision >= MAX_SAFE {
            return Err(Fault::RevisionConflict);
        }
        let prepared = self.pending.take().ok_or(Fault::RevisionConflict)?;
        if prepared.request_id != request_id || prepared.epoch != self.epoch {
            self.pending = Some(prepared);
            return Err(Fault::RevisionConflict);
        }
        self.last_frame = frame;
        self.values = prepared.next_values;
        self.revision += 1;
        let receipt = AppliedReceipt {
            status: "applied".to_string(),
            request_id: request_id.to_string(),
            epoch: self.epoch,
            revision: self.revision,
            applied_frame: frame.to_string(),
            effective_values: prepared.effective_values,
        };
        if let Some(cached) = self.cache.get_mut(request_id) {
            cached.receipt = TransactionReceipt::Applied(receipt.clone());
        }
        Ok(receipt)
    }

    /// 取消尚未提交到音频块的待生效事务（例如被紧急静音覆盖）。
    /// 同时作废其缓存的 accepted 回执，使同一请求重试时重新走校验，而非返回永远无法生效的接受回执。
    pub fn abort_pending(&mut self) -> bool {
        let Some(prepared) = self.pending.take() else {
            return false;
        };
        if matches!(
            self.cache
                .get(&prepared.request_id)
                .map(|entry| &entry.receipt),
            Some(TransactionReceipt::Accepted(_))
        ) {
            self.cache.remove(&prepared.request_id);
            self.cache_order.retain(|id| id != &prepared.request_id);
        }
        true
    }

    pub fn event(&mut self, kind: impl Into<String>, frame: u64, payload: Value) -> Event {
        self.next_sequence += 1;
        Event {
            sequence: self.next_sequence,
            epoch: self.epoch,
            frame: frame.to_string(),
            kind: kind.into(),
            request_id: None,
            revision: self.revision,
            payload,
        }
    }

    fn evict_cache(&mut self) {
        while self.cache.len() > MAX_CACHE {
            if let Some(key) = self.cache_order.pop_front() {
                self.cache.remove(&key);
            }
        }
    }
}

fn command_hash(command: &Command) -> Result<String> {
    let bytes = serde_json::to_vec(command).map_err(|_| Fault::InvalidParam)?;
    let digest = Sha256::digest(bytes);
    Ok(format!("{digest:x}"))
}

fn validate_edits(
    edits: &[Edit],
    channel_id: &str,
    sample_rate: u32,
) -> Result<BTreeMap<String, f64>> {
    let mut values = BTreeMap::new();
    for edit in edits {
        if edit.channel_id != channel_id {
            return Err(Fault::InvalidParam);
        }
        if values.insert(edit.param.clone(), edit.value).is_some() {
            return Err(Fault::InvalidParam);
        }
        validate_range(&edit.param, edit.value, sample_rate)?;
    }
    if values.is_empty() {
        return Err(Fault::InvalidParam);
    }
    Ok(values)
}

fn validate_range(param: &str, value: f64, sample_rate: u32) -> Result<()> {
    let spec = parameter_spec(param).ok_or(Fault::InvalidParam)?;
    let max = if param.ends_with(".hz") {
        spec.max.min(f64::from(sample_rate) * 0.45)
    } else {
        spec.max
    };
    if !value.is_finite()
        || value < spec.min
        || value > max
        || ((value / spec.step).round() * spec.step - value).abs() > 1e-6
    {
        return Err(Fault::InvalidParam);
    }
    Ok(())
}

#[derive(Deserialize)]
struct Spec {
    id: String,
    min: f64,
    max: f64,
    step: f64,
    default: f64,
}

fn parameter_spec(param: &str) -> Option<&'static Spec> {
    parameters()?.get(param)
}

pub(crate) fn defaults() -> Result<BTreeMap<String, f64>> {
    Ok(parameters()
        .ok_or(Fault::Internal)?
        .iter()
        .map(|(id, spec)| (id.clone(), spec.default))
        .collect())
}

fn parameters() -> Option<&'static BTreeMap<String, Spec>> {
    #[derive(Deserialize)]
    struct Dictionary {
        version: u32,
        parameters: Vec<Spec>,
    }
    static PARAMS: std::sync::OnceLock<Option<BTreeMap<String, Spec>>> = std::sync::OnceLock::new();
    PARAMS
        .get_or_init(|| {
            let dictionary: Dictionary = serde_json::from_str(PARAMETERS_JSON).ok()?;
            if dictionary.version != PROTOCOL_VERSION {
                return None;
            }
            let mut map = BTreeMap::new();
            for spec in dictionary.parameters {
                if spec.step <= 0.
                    || spec.min > spec.max
                    || map.insert(spec.id.clone(), spec).is_some()
                {
                    return None;
                }
            }
            Some(map)
        })
        .as_ref()
}

#[cfg(test)]
mod tests {
    use super::*;
    fn sample() -> Value {
        serde_json::from_str(include_str!("../../../contracts/live/samples.v1.json")).unwrap()
    }
    #[test]
    fn matches_shared_wire_samples_and_rejects_stale_versions() {
        let wire = sample();
        let mut s =
            TransactionStore::with_audio_config("s1", 2, "mic1", 48000, BTreeMap::new()).unwrap();
        s.revision = 17;
        let cmd: Command = serde_json::from_value(wire["prepare"]["request"].clone()).unwrap();
        let prepared = s.prepare(cmd.clone()).unwrap();
        assert_eq!(
            prepared,
            serde_json::from_value(wire["prepare"]["response"].clone()).unwrap()
        );
        assert_eq!(s.revision(), 17);
        assert!(s.values().is_empty());
        assert!(s.apply_audio_block("stale", 1).is_err());
        let mut second = cmd.clone();
        second.request_id = "second".into();
        assert_eq!(
            s.prepare(second.clone()).unwrap_err(),
            Fault::RevisionConflict
        );
        let receipt = s.apply_audio_block("test-0001", 48000).unwrap();
        assert_eq!(
            receipt,
            serde_json::from_value(wire["apply"]["response"].clone()).unwrap()
        );
        assert_eq!(receipt.applied_frame, "48000");
        assert_eq!(receipt.revision, 18);
        assert!(matches!(
            s.prepare(cmd.clone()),
            Ok(TransactionReceipt::Applied(_))
        ));
        assert!(s.prepare(second.clone()).is_err());
        second.base_revision = 18;
        s.prepare(second).unwrap();
        assert!(s.apply_audio_block("second", 47999).is_err());
        assert_eq!(
            s.apply_audio_block("second", (1u64 << 53) + 1)
                .unwrap()
                .applied_frame,
            "9007199254740993"
        );
        let mut changed = cmd;
        changed.args.edits[0].value = -2.;
        assert_eq!(s.prepare(changed).unwrap_err(), Fault::InvalidParam);
    }
    #[test]
    fn invalid_batch_leaves_control_state_unchanged() {
        let mut s =
            TransactionStore::with_audio_config("s1", 2, "mic1", 44100, BTreeMap::new()).unwrap();
        let mut raw = sample()["prepare"]["request"].clone();
        raw["baseRevision"] = Value::from(0);
        let mut c: Command = serde_json::from_value(raw.clone()).unwrap();
        raw["bypass"] = Value::from(true);
        assert!(serde_json::from_value::<Command>(raw).is_err());
        for (key, value) in [
            ("input.gainDb", 1.),
            ("p0.hz", 20000.),
            ("unknown", 0.),
            ("pan", 0.001),
            ("mute", 0.5),
            ("level", f64::NAN),
        ] {
            let mut cmd = c.clone();
            cmd.args.edits.push(Edit {
                channel_id: "mic1".into(),
                param: key.into(),
                value,
            });
            assert_eq!(s.prepare(cmd).unwrap_err(), Fault::InvalidParam);
        }
        c.epoch = 1;
        assert_eq!(s.prepare(c).unwrap_err(), Fault::RevisionConflict);
        assert_eq!(s.revision(), 0);
        assert!(s.values().is_empty() && s.pending.is_none());
    }
}
