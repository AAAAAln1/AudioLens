use super::{parameter_spec, MAX_EDITS, MAX_SAFE};
use serde::{de::Error, Deserialize, Deserializer};
use std::collections::BTreeMap;

// JSON 的整数允许 1.0 和 1e0 等写法，范围与 JS 安全整数一致。
pub(super) fn counter<'de, D: Deserializer<'de>>(d: D) -> Result<u64, D::Error> {
    let n = f64::deserialize(d)?;
    if n.fract() != 0.0 || !(0.0..=MAX_SAFE as f64).contains(&n) {
        return Err(D::Error::custom("INVALID_PARAM"));
    }
    Ok(n as u64)
}

pub(super) fn version<'de, D: Deserializer<'de>>(d: D) -> Result<u32, D::Error> {
    u32::try_from(counter(d)?).map_err(D::Error::custom)
}

pub(super) fn sequence<'de, D: Deserializer<'de>>(d: D) -> Result<u64, D::Error> {
    match u64::deserialize(d)? {
        0 => Err(D::Error::custom("INVALID_PARAM")),
        n => Ok(n),
    }
}

pub(super) fn frame<'de, D: Deserializer<'de>>(d: D) -> Result<String, D::Error> {
    let text = String::deserialize(d)?;
    if text.parse::<u64>().is_ok_and(|n| n.to_string() == text) {
        Ok(text)
    } else {
        Err(D::Error::custom("INVALID_PARAM"))
    }
}

pub(super) fn valid_request_id(id: &str) -> bool {
    (1..=80).contains(&id.len())
        && id
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b"_-".contains(&b))
}

pub(super) fn request_id<'de, D: Deserializer<'de>>(d: D) -> Result<String, D::Error> {
    let id = String::deserialize(d)?;
    if !valid_request_id(&id) {
        return Err(D::Error::custom("INVALID_PARAM"));
    }
    Ok(id)
}

pub(super) fn optional_id<'de, D: Deserializer<'de>>(d: D) -> Result<Option<String>, D::Error> {
    let id = Option::<String>::deserialize(d)?;
    if id.as_deref().is_some_and(|s| !valid_request_id(s)) {
        return Err(D::Error::custom("INVALID_PARAM"));
    }
    Ok(id)
}

fn status<'de, D: Deserializer<'de>>(d: D, expected: &str) -> Result<String, D::Error> {
    let value = String::deserialize(d)?;
    if value != expected {
        return Err(D::Error::custom("INVALID_PARAM"));
    }
    Ok(value)
}

pub(super) fn applied<'de, D: Deserializer<'de>>(d: D) -> Result<String, D::Error> {
    status(d, "applied")
}

pub(super) fn accepted<'de, D: Deserializer<'de>>(d: D) -> Result<String, D::Error> {
    status(d, "accepted")
}

pub(super) fn values<'de, D: Deserializer<'de>>(d: D) -> Result<BTreeMap<String, f64>, D::Error> {
    let values = BTreeMap::<String, f64>::deserialize(d)?;
    if !(1..=MAX_EDITS).contains(&values.len())
        || values.keys().any(|k| parameter_spec(k).is_none())
    {
        return Err(D::Error::custom("INVALID_PARAM"));
    }
    Ok(values)
}
