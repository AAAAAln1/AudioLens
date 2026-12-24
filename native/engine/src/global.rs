//! 宿主将本命令作为独立进程启动。本机授权覆盖本次设置和管道断开后的条件归还。
mod journal;
mod policy;
#[cfg(test)]
mod tests;

use audiolens_engine::{
    devices::Devices,
    routing::{
        recovery::{Action, Destination, Intent, Observation, Record, Scope},
        Emergency, Id,
    },
    Fault, Result,
};
use serde::{Deserialize, Serialize};
use std::io::{BufRead, BufReader};
use std::{sync::mpsc, time::Duration};

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Role {
    Console,
    Media,
}
const ROLES: [Role; 2] = [Role::Console, Role::Media];
impl Role {
    fn scope(self) -> Scope {
        match self {
            Self::Console => Scope::Console,
            Self::Media => Scope::Media,
        }
    }
}

trait Backend {
    fn read(&self, role: Role) -> Result<String>;
    fn available(&self, id: &str) -> Result<()>;
    fn revision(&self, role: Role) -> u64;
    fn write(&self, role: Role, expected: &str, id: &str, revision: u64) -> Result<()>;
    fn receipt(&self, role: Role, before: u64) -> Result<u64>;
}

#[derive(Serialize, Deserialize, Debug, PartialEq)]
#[serde(deny_unknown_fields)]
struct Snapshot {
    session: String,
    target: String,
    console: String,
    multimedia: String,
}

fn endpoint(key: &str) -> bool {
    key.len() == 64
        && key
            .bytes()
            .all(|c| c.is_ascii_hexdigit() && !c.is_ascii_uppercase())
}

impl Snapshot {
    fn original(&self, role: Role) -> &str {
        match role {
            Role::Console => &self.console,
            Role::Media => &self.multimedia,
        }
    }

    fn verify_originals(&self, read: impl Fn(Role) -> Result<String>) -> Result<()> {
        for role in ROLES {
            if self.original(role) != self.target && read(role)? != self.original(role) {
                return Err(Fault::IncompleteSession);
            }
        }
        Ok(())
    }

    fn validate(&self, session: &str) -> Result<()> {
        if self.session != session {
            return Err(Fault::RevisionConflict);
        }
        if ![&self.console, &self.multimedia, &self.target]
            .iter()
            .all(|id| endpoint(id))
        {
            return Err(Fault::InvalidParam);
        }
        Ok(())
    }
}

struct Guard<'a, B> {
    api: &'a B,
    snapshot: Snapshot,
    initial: [u64; 2],
    // 只有当前进程连续监护且写后读回的角色才有所有权证据。
    receipts: [Option<u64>; 2],
}

impl<'a, B: Backend> Guard<'a, B> {
    fn prepare(api: &'a B, session: &str, target: &str) -> Result<Self> {
        let initial = ROLES.map(|role| api.revision(role));
        let snapshot = Snapshot {
            session: session.into(),
            target: target.into(),
            console: api.read(Role::Console)?,
            multimedia: api.read(Role::Media)?,
        };
        snapshot.validate(session)?;
        for id in [target, &snapshot.console, &snapshot.multimedia] {
            api.available(id)?;
        }
        Ok(Self {
            api,
            snapshot,
            initial,
            receipts: [None; 2],
        })
    }

    fn claim(&mut self, role: Role) -> Result<()> {
        let index = role as usize;
        if self.receipts[index].is_some() {
            return Ok(());
        }
        let target = &self.snapshot.target;
        if self.api.read(role)? != *target {
            return Err(Fault::RevisionConflict);
        }
        let revision = self.api.receipt(role, self.initial[index])?;
        if revision <= self.initial[index] || self.api.read(role)? != *target {
            return Err(Fault::RevisionConflict);
        }
        self.receipts[index] = Some(revision);
        Ok(())
    }

    fn apply(&mut self) -> Result<()> {
        for role in ROLES {
            let original = self.snapshot.original(role);
            let target = &self.snapshot.target;
            if original == target {
                continue;
            }
            // Windows 11 设置控制台默认输出时会同时切换媒体输出；
            // 已被系统联动切到目标的角色不再重复写入，但仍须取得自身变更回执。
            if self.api.read(role)? != *target {
                let before = self.initial[role as usize];
                self.api.write(role, original, target, before)?;
            }
            self.claim(role)?;
        }
        self.check()
    }

    fn check(&self) -> Result<()> {
        for role in ROLES {
            let i = role as usize;
            if self.api.read(role)? != self.snapshot.target
                || self.api.revision(role) != self.receipts[i].unwrap_or(self.initial[i])
            {
                return Err(Fault::RevisionConflict);
            }
        }
        Ok(())
    }

    // 输出耳机被拔掉后改用另一真实输出：只更新归还目标，仍在写的虚拟入口与回执不变。
    fn retarget(&mut self, id: &str) -> Result<()> {
        if !endpoint(id) {
            return Err(Fault::InvalidParam);
        }
        self.api.available(id)?;
        self.snapshot.console = id.to_owned();
        self.snapshot.multimedia = id.to_owned();
        Ok(())
    }

    fn restore_one(&self, role: Role) -> Result<()> {
        let original = self.snapshot.original(role);
        if original == self.snapshot.target {
            return Ok(());
        }
        let Some(revision) = self.receipts[role as usize] else {
            // 未提交或回执丢失，绝不能仅凭相同目标推断所有权。
            return if self.api.read(role)? == original {
                Ok(())
            } else {
                Err(Fault::IncompleteSession)
            };
        };
        let record = Record {
            owner: Id::new(&self.snapshot.session)?,
            scope: role.scope(),
            original: Destination::Endpoint(Id::new(original)?),
            written: Id::new(&self.snapshot.target)?,
            user_revision: revision,
        };
        let seen = Observation {
            scope: role.scope(),
            current: Some(Destination::Endpoint(Id::new(&self.api.read(role)?)?)),
            owner: Some(record.owner.clone()),
            user_revision: Some(self.api.revision(role)),
            original_available: self.api.available(original).is_ok(),
            reliable_write: true,
        };
        match record.decide(
            &record.owner,
            &seen,
            &Emergency::default(),
            Intent::LocalConfirmed,
        ) {
            Action::OriginalObserved => Ok(()),
            Action::ConditionalWrite => {
                self.api
                    .write(role, &self.snapshot.target, original, revision)?;
                if self.api.read(role)? != original {
                    return Err(Fault::IncompleteSession);
                }
                Ok(())
            }
            Action::ReconnectOriginal => Err(Fault::DeviceLost),
            _ => Err(Fault::RevisionConflict),
        }
    }

    fn restore(&self) -> Result<()> {
        // 一个角色归还失败也必须继续检查另一个角色。
        let results = ROLES.map(|role| self.restore_one(role));
        results.into_iter().collect::<Result<()>>()?;
        self.snapshot.verify_originals(|role| self.api.read(role))
    }
}

fn parse<'a>(verb: &str, args: &'a [String]) -> Result<(&'a str, Option<&'a str>)> {
    let Some((flag, params)) = args.split_last() else {
        return Err(Fault::ApprovalRequired);
    };
    if flag != "--local-authorized" {
        return Err(Fault::ApprovalRequired);
    }
    let (session, target) = match (verb, params) {
        ("global-set", [session, id]) if endpoint(id) => (session, Some(id.as_str())),
        ("global-restore", [session]) => (session, None),
        _ => return Err(Fault::InvalidParam),
    };
    if session.len() != 32 || !session.bytes().all(|c| c.is_ascii_hexdigit()) {
        return Err(Fault::InvalidParam);
    }
    Ok((session, target))
}

#[derive(Debug, PartialEq, Eq)]
enum Signal {
    Restore,
    Retarget(String),
    Closed,
    Invalid,
}

fn read_signal(line: &str) -> Signal {
    match line.trim_end_matches(['\r', '\n']) {
        "restore" => Signal::Restore,
        text if text.starts_with("retarget ") => {
            let id = &text["retarget ".len()..];
            if endpoint(id) {
                Signal::Retarget(id.to_owned())
            } else {
                Signal::Invalid
            }
        }
        _ => Signal::Invalid,
    }
}

#[test]
fn guard_commands_are_exact() {
    let id = "a".repeat(64);
    assert_eq!(read_signal("restore\n"), Signal::Restore);
    assert_eq!(read_signal(&format!("retarget {id}\n")), Signal::Retarget(id));
    for bad in ["", "rest", "restore extra", "retarget", "retarget x", "other\n"] {
        assert_eq!(read_signal(bad), Signal::Invalid, "{bad}");
    }
}

fn supervise<B: Backend>(
    guard: &mut Guard<B>,
    journal: &journal::Journal,
    managed: bool,
) -> Result<()> {
    let (tx, rx) = mpsc::channel();
    std::thread::Builder::new()
        .spawn(move || {
            let mut reader = BufReader::new(std::io::stdin().lock());
            let mut line = String::new();
            loop {
                line.clear();
                match reader.read_line(&mut line) {
                    Ok(0) | Err(_) => {
                        let _ = tx.send(Signal::Closed);
                        return;
                    }
                    Ok(_) => {
                        let signal = read_signal(&line);
                        let stop = matches!(signal, Signal::Restore | Signal::Invalid);
                        if tx.send(signal).is_err() || stop {
                            return;
                        }
                    }
                }
            }
        })
        .map_err(|_| Fault::Internal)?;
    super::emit(&serde_json::json!({"event":"applied"}))?;
    loop {
        match rx.recv_timeout(Duration::from_millis(150)) {
            Ok(Signal::Restore) => return Ok(()),
            Ok(Signal::Retarget(id)) => {
                guard.retarget(&id)?;
                journal.update(&guard.snapshot)?;
            }
            Ok(Signal::Closed) if !managed => return Ok(()),
            Ok(Signal::Closed | Signal::Invalid) => return Err(Fault::InvalidParam),
            Err(mpsc::RecvTimeoutError::Disconnected) => return Err(Fault::Internal),
            Err(mpsc::RecvTimeoutError::Timeout) => (),
        }
        if !managed && journal.requested()? {
            return Ok(());
        }
        guard.check()?;
    }
}

pub(super) fn run(verb: &str, args: &[String]) -> Result<()> {
    let (session, target) = parse(verb, args)?;
    let journal = journal::Journal::open(session)?;
    if let Some(target) = target {
        let _lock = journal.lock()?;
        let devices = Devices::new()?;
        let api = policy::Policy::new(&devices)?;
        let mut guard = Guard::prepare(&api, session, target)?;
        let managed = std::env::var_os("AUDIOLENS_GUARD_OUTPUT").is_some();
        if managed {
            let output =
                std::env::var("AUDIOLENS_GUARD_OUTPUT").map_err(|_| Fault::InvalidParam)?;
            let defaults = devices.verify_takeover(target, &output)?;
            if std::env::var("AUDIOLENS_GUARD_DEFAULTS").ok() != Some(defaults.join(","))
                || guard.snapshot.console != defaults[0]
                || guard.snapshot.multimedia != defaults[1]
            {
                return Err(Fault::RevisionConflict);
            }
            journal.acknowledge_manual_restore(&defaults)?;
        }
        journal.save(&guard.snapshot)?;
        // 启动写入失败仍回滚，进入监护后只有明确的恢复请求才能直放。
        let outcome = match guard.apply() {
            Ok(()) if managed => {
                supervise(&mut guard, &journal, true).map_err(|_| Fault::IncompleteSession)
            }
            Ok(()) => supervise(&mut guard, &journal, false),
            Err(reason) => Err(reason),
        };
        // 宿主异常退出（如输出耳机被拔掉）时可能没有发出恢复命令，仍需条件恢复并清理记录。
        if managed && outcome.is_err() {
            guard.restore()?;
            journal.clear()?;
            return outcome;
        }
        guard.restore()?;
        journal.clear()?;
        outcome?;
    } else {
        journal.request_restore(session, |snapshot| {
            let devices = Devices::new()?;
            snapshot.verify_originals(|role| devices.render_default(role.native()))
        })?;
    }
    super::emit(&serde_json::json!({"event":"restored"}))
}
