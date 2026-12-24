use crate::{Fault, Result};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::collections::{BTreeMap, BTreeSet};

/// 直接传入 devices::Endpoint.id。禁止从名称、顺序或稳定关联线索生成替代 ID。
#[derive(Clone, PartialEq, Eq, PartialOrd, Ord, Serialize, Deserialize)]
#[serde(try_from = "String")]
pub struct Id(String);

impl TryFrom<String> for Id {
    type Error = &'static str;
    fn try_from(raw: String) -> std::result::Result<Self, Self::Error> {
        if raw.is_empty() || raw.contains('\0') {
            Err("端点标识无效")
        } else {
            Ok(Self(raw))
        }
    }
}

impl Id {
    pub fn new(raw: &str) -> Result<Self> {
        Self::try_from(raw.to_owned()).map_err(|_| Fault::InvalidParam)
    }
    pub fn as_str(&self) -> &str {
        &self.0
    }
    pub fn short(&self) -> String {
        format!("{:x}", Sha256::digest(self.0.as_bytes()))[..12].to_owned()
    }
}

impl std::fmt::Debug for Id {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(&self.short())
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Kind {
    PhysicalRender,
    VirtualRender,
    VirtualCapture,
    PhysicalCapture,
    Unknown,
}

/// 已由后端验证为交错 float32。通道掩码变化也需要重新协商。
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Mix {
    pub rate: u32,
    pub channels: u16,
    pub mask: Option<u32>,
}

#[derive(Clone, Debug)]
pub struct Output {
    pub id: Id,
    pub stable_hint: Option<Id>,
    pub kind: Kind,
    pub available: bool,
    pub mix: Option<Mix>,
}

impl Output {
    pub(super) fn eligible(&self) -> Result<Mix> {
        if self.kind != Kind::PhysicalRender {
            return Err(Fault::RouteCycle);
        }
        if !self.available {
            return Err(Fault::DeviceLost);
        }
        self.mix
            .filter(|m| {
                matches!(m.rate, 44100 | 48000 | 96000)
                    && matches!(m.channels, 1 | 2)
                    && m.mask
                        .is_none_or(|mask| mask == 0 || mask.count_ones() == u32::from(m.channels))
            })
            .ok_or(Fault::Unsupported)
    }
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct Revision {
    pub key: Id,
    pub revision: u64,
}

/// 仅引用独立库中的版本，忘记设备不会删除预设或草稿。
#[derive(Clone, Default, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct Binding {
    pub preset: Option<Revision>,
    pub compensation: Option<Revision>,
    pub draft: Option<Revision>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
struct Known {
    hint: Option<Id>,
    binding: Binding,
}

/// 每条物理总线单独保存。仅加载本机可信配置，导入预设不得导入设备授权。
#[derive(Clone, Default, Debug, Serialize, Deserialize)]
pub struct Preferences {
    known: BTreeMap<Id, Known>,
    priority: Option<Vec<Id>>,
    pub(super) last: Option<Id>,
}

impl Preferences {
    pub fn confirm(&mut self, output: &Output) -> Result<()> {
        output.eligible()?;
        let entry = self
            .known
            .entry(output.id.clone())
            .or_insert_with(|| Known {
                hint: None,
                binding: Binding::default(),
            });
        if output.stable_hint.is_some() {
            entry.hint.clone_from(&output.stable_hint);
        }
        Ok(())
    }

    pub fn associations(&self, output: &Output) -> Vec<&Id> {
        self.known
            .iter()
            .filter(|(id, k)| **id != output.id && k.hint.is_some() && k.hint == output.stable_hint)
            .map(|(id, _)| id)
            .collect()
    }

    pub fn binding(&self, id: &Id) -> Result<&Binding> {
        self.known
            .get(id)
            .map(|k| &k.binding)
            .ok_or(Fault::ApprovalRequired)
    }

    pub fn bind(&mut self, id: &Id, binding: Binding) -> Result<()> {
        self.known
            .get_mut(id)
            .ok_or(Fault::ApprovalRequired)?
            .binding = binding;
        Ok(())
    }

    pub fn prioritize(&mut self, order: Option<Vec<Id>>) -> Result<()> {
        if let Some(ids) = &order {
            let mut seen = BTreeSet::new();
            for id in ids {
                self.binding(id)?;
                if !seen.insert(id) {
                    return Err(Fault::InvalidParam);
                }
            }
        }
        self.priority = order;
        Ok(())
    }

    pub fn forget(&mut self, id: &Id) {
        self.known.remove(id);
        if let Some(order) = &mut self.priority {
            order.retain(|i| i != id);
        }
        if self.last.as_ref() == Some(id) {
            self.last = None;
        }
    }

    pub(super) fn suggest(
        &self,
        devices: &[Output],
        pin: Option<&Id>,
        active: Option<&Id>,
    ) -> Option<Id> {
        // 同一个 ID 出现两次表示快照存在歧义，不能按列表顺序取第一条。
        let mut observed = BTreeMap::new();
        for device in devices {
            observed
                .entry(&device.id)
                .and_modify(|valid| *valid = false)
                .or_insert_with(|| device.eligible().is_ok());
        }
        let eligible = |id: &Id| self.known.contains_key(id) && observed.get(id) == Some(&true);
        if let Some(id) = pin {
            return eligible(id).then(|| id.clone());
        }
        if let Some(list) = &self.priority {
            // 当前设备正常时，只展示排在它之前的选项，绝不自动改动意图。
            return list
                .iter()
                .take_while(|id| Some(*id) != active)
                .find(|id| eligible(id))
                .cloned();
        }
        self.last.as_ref().filter(|id| eligible(id)).cloned()
    }
}
