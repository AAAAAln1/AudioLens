//! 一条经验证可分离的立体声线只能分配一次。整个计划通过前不得写系统设置。
use super::{Id, Kind, Output};
use crate::Fault;
use std::collections::BTreeSet;

#[derive(Clone, Debug, PartialEq, Eq, PartialOrd, Ord)]
pub enum Path {
    App(Id),
    Global,
    Microphone,
}

pub struct Port {
    pub id: Id,
    pub kind: Kind,
}

pub struct Cable {
    pub line: Id,
    pub render: Port,
    pub capture: Port,
    /// 已核验两端配对、格式、并发可用性和信号可分离性。
    pub verified: bool,
    pub permitted: bool,
}

pub struct Request<'a> {
    pub apps: &'a [Id],
    pub global: bool,
    pub microphone: bool,
    pub return_excluded: bool,
    pub physical: &'a Output,
}

#[derive(Debug, PartialEq, Eq)]
pub struct Assignment {
    pub path: Path,
    pub line: Id,
    pub render: Id,
    pub capture: Id,
}

#[derive(Debug, PartialEq, Eq)]
pub enum Refusal {
    Invalid(Fault),
    Shortage {
        required: usize,
        usable: usize,
        missing: Vec<Path>,
    },
}

pub fn plan(request: Request<'_>, cables: &[Cable]) -> Result<Vec<Assignment>, Refusal> {
    use Refusal::Invalid;
    request.physical.eligible().map_err(Invalid)?;
    let mut paths: Vec<_> = request.apps.iter().cloned().map(Path::App).collect();
    if paths.iter().collect::<BTreeSet<_>>().len() != paths.len() {
        return Err(Invalid(Fault::InvalidParam));
    }
    if request.global {
        paths.push(Path::Global);
    }
    if request.microphone {
        if !request.return_excluded {
            return Err(Invalid(Fault::RouteCycle));
        }
        paths.push(Path::Microphone);
    }
    let mut ports = BTreeSet::from([&request.physical.id]);
    let mut lines = BTreeSet::new();
    let mut usable = Vec::new();
    for cable in cables {
        if !cable.verified || !cable.permitted {
            continue;
        }
        if cable.render.kind != Kind::VirtualRender || cable.capture.kind != Kind::VirtualCapture {
            return Err(Invalid(Fault::InvalidParam));
        }
        // 除同一线外，还要拒绝不同别名共享任意一端或与最终物理输出重合。
        if !lines.insert(&cable.line)
            || !ports.insert(&cable.render.id)
            || !ports.insert(&cable.capture.id)
        {
            return Err(Invalid(Fault::RouteCycle));
        }
        usable.push(cable);
    }
    if usable.len() < paths.len() {
        return Err(Refusal::Shortage {
            required: paths.len(),
            usable: usable.len(),
            missing: paths.split_off(usable.len()),
        });
    }
    Ok(paths
        .into_iter()
        .zip(usable)
        .map(|(path, c)| Assignment {
            path,
            line: c.line.clone(),
            render: c.render.id.clone(),
            capture: c.capture.id.clone(),
        })
        .collect())
}
