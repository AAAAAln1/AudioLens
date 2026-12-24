use super::*;
use std::cell::{Cell, RefCell};

const SESSION: &str = "0123456789abcdef0123456789abcdef";
fn key(n: u8) -> String {
    format!("{n:064x}")
}

struct Fake {
    current: RefCell<[String; 2]>,
    sequence: [Cell<u64>; 2],
    missing: Cell<u8>,
    reject: Cell<Option<Role>>,
    ignored: Cell<Option<Role>>,
    coupled: Cell<bool>,
    calls: RefCell<Vec<Role>>,
}
impl Fake {
    fn new() -> Self {
        Self {
            current: RefCell::new([key(1), key(2)]),
            sequence: Default::default(),
            missing: Cell::new(0),
            reject: Cell::new(None),
            ignored: Cell::new(None),
            coupled: Cell::new(false),
            calls: Default::default(),
        }
    }
    fn change(&self, role: Role, id: &str) {
        self.current.borrow_mut()[role as usize] = id.into();
        self.sequence[role as usize].set(self.revision(role) + 1);
    }
    fn prepare(&self) -> Guard<'_, Self> {
        Guard::prepare(self, SESSION, &key(3)).unwrap()
    }
}
impl Backend for Fake {
    fn read(&self, role: Role) -> Result<String> {
        Ok(self.current.borrow()[role as usize].clone())
    }
    fn available(&self, id: &str) -> Result<()> {
        if id == key(self.missing.get()) {
            Err(Fault::DeviceLost)
        } else {
            Ok(())
        }
    }
    fn revision(&self, role: Role) -> u64 {
        self.sequence[role as usize].get()
    }
    fn write(&self, role: Role, expected: &str, id: &str, revision: u64) -> Result<()> {
        if self.read(role)? != expected || self.revision(role) != revision {
            return Err(Fault::RevisionConflict);
        }
        self.calls.borrow_mut().push(role);
        if self.reject.get() == Some(role) {
            return Err(Fault::Unsupported);
        }
        if self.ignored.get() != Some(role) {
            if self.coupled.get() && role == Role::Console {
                self.change(Role::Console, id);
                self.change(Role::Media, id);
            } else {
                self.change(role, id);
            }
        }
        Ok(())
    }
    fn receipt(&self, role: Role, _: u64) -> Result<u64> {
        Ok(self.revision(role))
    }
}

#[test]
fn strict_authorization_and_ids() {
    let mut args = vec![SESSION.into(), key(3)];
    assert_eq!(parse("global-set", &args), Err(Fault::ApprovalRequired));
    args.push("--local-authorized".into());
    assert!(parse("global-set", &args).is_ok());
    args[1] = "A".repeat(64);
    assert_eq!(parse("global-set", &args), Err(Fault::InvalidParam));
    args.remove(1);
    assert!(parse("global-restore", &args).is_ok());
    args[0] = "../escape".into();
    assert_eq!(parse("global-restore", &args), Err(Fault::InvalidParam));
}

#[test]
fn distinct_roles_restore_separately() {
    let api = Fake::new();
    let mut guard = api.prepare();
    guard.apply().unwrap();
    assert_eq!(*api.current.borrow(), [key(3), key(3)]);
    guard.restore().unwrap();
    assert_eq!(*api.current.borrow(), [key(1), key(2)]);
    guard.restore().unwrap();
    assert_eq!(api.calls.borrow().len(), 4);
}

#[test]
fn coupled_console_change_claims_both_roles_and_restores_once() {
    let api = Fake::new();
    api.change(Role::Media, &key(1));
    api.coupled.set(true);
    let mut guard = api.prepare();
    guard.apply().unwrap();
    assert_eq!(*api.current.borrow(), [key(3), key(3)]);
    assert_eq!(*api.calls.borrow(), [Role::Console]);
    guard.restore().unwrap();
    assert_eq!(*api.current.borrow(), [key(1), key(1)]);
    assert_eq!(*api.calls.borrow(), [Role::Console, Role::Console]);
}

#[test]
fn never_claim_preexisting_target() {
    let api = Fake::new();
    api.change(Role::Console, &key(3));
    let mut guard = api.prepare();
    guard.apply().unwrap();
    api.change(Role::Console, &key(4));
    guard.restore().unwrap();
    assert_eq!(*api.current.borrow(), [key(4), key(2)]);
    assert_eq!(*api.calls.borrow(), [Role::Media, Role::Media]);
}

#[test]
fn preserve_external_change_even_if_switched_back() {
    for back in [false, true] {
        let api = Fake::new();
        let mut guard = api.prepare();
        guard.apply().unwrap();
        api.change(Role::Console, &key(4));
        if back {
            api.change(Role::Console, &key(3));
        }
        assert_eq!(guard.check(), Err(Fault::RevisionConflict));
        assert_eq!(guard.restore(), Err(Fault::RevisionConflict));
        assert_eq!(
            *api.current.borrow(),
            [key(if back { 3 } else { 4 }), key(2)]
        );
    }
}

#[test]
fn partial_failure_restores_first_role() {
    let api = Fake::new();
    let mut guard = api.prepare();
    api.reject.set(Some(Role::Media));
    assert_eq!(guard.apply(), Err(Fault::Unsupported));
    guard.restore().unwrap();
    assert_eq!(*api.current.borrow(), [key(1), key(2)]);
}

#[test]
fn missing_original_does_not_redirect_to_fallback() {
    let api = Fake::new();
    let mut guard = api.prepare();
    guard.apply().unwrap();
    api.missing.set(1);
    assert_eq!(guard.restore(), Err(Fault::DeviceLost));
    assert_eq!(*api.current.borrow(), [key(3), key(2)]);
}

#[test]
fn success_without_readback_is_not_completion() {
    let api = Fake::new();
    let mut guard = api.prepare();
    api.ignored.set(Some(Role::Media));
    assert_eq!(guard.apply(), Err(Fault::RevisionConflict));
    api.ignored.set(Some(Role::Console));
    assert_eq!(guard.restore(), Err(Fault::IncompleteSession));
}

#[test]
fn no_receipt_no_restore() {
    let api = Fake::new();
    let guard = api.prepare();
    api.change(Role::Console, &key(3));
    assert_eq!(guard.restore(), Err(Fault::IncompleteSession));
    assert!(api.calls.borrow().is_empty());
}

#[test]
fn isolated_journal_excludes_other_sessions_and_never_overwrites() {
    use std::{fs, time::SystemTime};
    let nonce = SystemTime::now()
        .duration_since(SystemTime::UNIX_EPOCH)
        .unwrap()
        .as_nanos();
    let root = std::env::temp_dir().join(format!("audiolens-guard-{}-{nonce}", std::process::id()));
    fs::create_dir(&root).unwrap();
    let journal = journal::Journal::at(root.clone(), SESSION);
    let lock = journal.lock().unwrap();
    assert_eq!(journal.lock().unwrap_err(), Fault::DeviceBusy);
    let snapshot = Fake::new().prepare().snapshot;
    journal.save(&snapshot).unwrap();
    assert_eq!(journal.load(SESSION).unwrap(), snapshot);
    assert_eq!(journal.load(&"a".repeat(32)), Err(Fault::RevisionConflict));
    assert_eq!(journal.save(&snapshot), Err(Fault::IncompleteSession));
    assert_eq!(
        journal.acknowledge_manual_restore(&[key(1), key(3), key(4)]),
        Err(Fault::IncompleteSession)
    );
    assert_eq!(journal.load(SESSION).unwrap(), snapshot);
    journal
        .acknowledge_manual_restore(&[key(1), key(2), key(4)])
        .unwrap();
    journal.save(&snapshot).unwrap();
    std::thread::scope(|scope| {
        let request = scope.spawn(|| journal.request_restore(SESSION, |_| panic!("监护仍在运行")));
        for _ in 0..100 {
            if journal.requested().unwrap() {
                break;
            }
            std::thread::sleep(Duration::from_millis(10));
        }
        assert!(journal.requested().unwrap());
        journal.clear().unwrap();
        request.join().unwrap().unwrap();
    });
    drop(lock);
    journal.save(&snapshot).unwrap();
    let api = Fake::new();
    api.change(Role::Media, &key(3));
    let verify = |s: &Snapshot| s.verify_originals(|role| api.read(role));
    assert_eq!(
        journal.request_restore(SESSION, verify),
        Err(Fault::IncompleteSession)
    );
    assert_eq!(journal.load(SESSION).unwrap(), snapshot);
    api.change(Role::Media, &key(2));
    journal.request_restore(SESSION, verify).unwrap();
    assert!(api.calls.borrow().is_empty());
    fs::remove_dir_all(root).unwrap();
}

#[test]
fn retarget_updates_restore_target_with_existing_output() {
    let api = Fake::new();
    let mut guard = api.prepare();
    guard.apply().unwrap();
    api.missing.set(9);
    assert_eq!(guard.retarget(&key(9)), Err(Fault::DeviceLost));
    assert_eq!(guard.snapshot.console, key(1));
    guard.retarget(&key(4)).unwrap();
    assert_eq!(guard.snapshot.console, key(4));
    assert_eq!(guard.snapshot.multimedia, key(4));
    guard.restore().unwrap();
    assert_eq!(*api.current.borrow(), [key(4), key(4)]);
}

#[test]
fn fresh_output_acknowledges_stale_journal() {
    use std::fs;
    let root = std::env::temp_dir().join(format!(
        "audiolens-guard-fresh-{}-{}",
        std::process::id(),
        std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_nanos()
    ));
    fs::create_dir(&root).unwrap();
    let journal = journal::Journal::at(root.clone(), SESSION);
    let snapshot = Fake::new().prepare().snapshot;
    journal.save(&snapshot).unwrap();
    // 原耳机已拔掉，用户改选扬声器作为默认输出，不再是旧记录里的虚拟入口。
    journal
        .acknowledge_manual_restore(&[key(4), key(4), key(5)])
        .unwrap();
    assert_eq!(journal.load(SESSION), Err(Fault::IncompleteSession));
    journal.save(&snapshot).unwrap();
    fs::remove_dir_all(root).unwrap();
}
