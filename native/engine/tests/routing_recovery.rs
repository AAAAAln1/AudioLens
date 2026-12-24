use audiolens_engine::{
    routing::{isolation::*, recovery::*, *},
    Fault,
};

fn id(raw: &str) -> Id {
    Id::new(raw).unwrap()
}
fn cables() -> Vec<Cable> {
    (0..4)
        .map(|i| Cable {
            line: id(&format!("wire-{i}")),
            render: Port {
                id: id(&format!("play-{i}")),
                kind: Kind::VirtualRender,
            },
            capture: Port {
                id: id(&format!("capture-{i}")),
                kind: Kind::VirtualCapture,
            },
            verified: true,
            permitted: true,
        })
        .collect()
}
fn physical() -> Output {
    Output {
        id: id("phones"),
        kind: Kind::PhysicalRender,
        stable_hint: None,
        available: true,
        mix: Some(Mix {
            rate: 44100,
            channels: 2,
            mask: None,
        }),
    }
}
fn request<'a>(d: &'a Output, apps: &'a [Id]) -> Request<'a> {
    Request {
        physical: d,
        apps,
        global: true,
        microphone: true,
        return_excluded: true,
    }
}

#[test]
fn four_separate_paths_or_no_plan() {
    let d = physical();
    let apps = [id("music"), id("game")];
    let mut wires = cables();
    let assigned = plan(request(&d, &apps), &wires).unwrap();
    assert_eq!(assigned.len(), 4);
    assert_eq!(assigned[0].path, Path::App(id("music")));
    assert_eq!(assigned[1].path, Path::App(id("game")));
    assert_eq!(assigned[2].path, Path::Global);
    assert_eq!(assigned[3].path, Path::Microphone);
    for (a, w) in assigned.iter().zip(&wires) {
        assert_eq!(a.line, w.line);
        assert_eq!(a.render, w.render.id);
        assert_eq!(a.capture, w.capture.id);
    }
    let shortage = Err(Refusal::Shortage {
        required: 4,
        usable: 3,
        missing: vec![Path::Microphone],
    });
    assert_eq!(plan(request(&d, &apps), &wires[..3]), shortage);
    wires[2].permitted = false;
    assert_eq!(plan(request(&d, &apps), &wires), shortage);
    wires[2].permitted = true;
    wires[0].verified = false;
    assert_eq!(plan(request(&d, &apps), &wires), shortage);
    let mut r = request(&d, &apps);
    r.global = false;
    assert_eq!(plan(r, &wires).unwrap().len(), 3);
}

#[test]
fn reject_shared_edges_direction_errors_and_return_audio() {
    let d = physical();
    let apps = [id("one"), id("two")];
    for scenario in 0..8 {
        let mut w = cables();
        let mut r = request(&d, &apps);
        match scenario {
            0 => w[3].line = w[0].line.clone(),
            1 => w[3].capture.id = w[0].capture.id.clone(),
            2 => w[3].render.id = w[1].capture.id.clone(),
            3 => w[2].render.id = d.id.clone(),
            4 => w[0].capture.id = w[0].render.id.clone(),
            5 => r.return_excluded = false,
            6 => w[1].capture.kind = Kind::VirtualRender,
            _ => w[0].render.kind = Kind::PhysicalCapture,
        }
        let err = if scenario < 6 {
            Fault::RouteCycle
        } else {
            Fault::InvalidParam
        };
        assert_eq!(plan(r, &w), Err(Refusal::Invalid(err)));
    }
    assert!(plan(request(&d, &[id("dup"), id("dup")]), &cables()).is_err());
    let mut default = d;
    default.kind = Kind::VirtualRender;
    assert!(plan(request(&default, &apps), &cables()).is_err());
}

fn snapshot(scope: Scope) -> (Record, Observation) {
    let record = Record {
        owner: id("session"),
        scope: scope.clone(),
        original: Destination::Endpoint(id("original")),
        written: id("line-in"),
        user_revision: 17,
    };
    let obs = Observation {
        scope,
        current: Some(Destination::Endpoint(record.written.clone())),
        owner: Some(record.owner.clone()),
        user_revision: Some(17),
        original_available: true,
        reliable_write: true,
    };
    (record, obs)
}

#[test]
fn mute_then_return_and_return_then_mute_need_independent_readback() {
    for scope in [
        Scope::Media,
        Scope::Console,
        Scope::Communications,
        Scope::App(id("game")),
    ] {
        let (record, mut seen) = snapshot(scope);
        let e = Emergency::default();
        let saved = serde_json::to_string(&record).unwrap();
        let restored: Record = serde_json::from_str(&saved).unwrap();
        assert_eq!(restored, record);
        let decide = |s: &Observation, i| restored.decide(&record.owner, s, &e, i);
        assert_eq!(decide(&seen, Intent::Automatic), Action::ConditionalWrite);
        e.stop();
        assert_eq!(
            decide(&seen, Intent::Automatic),
            Action::ConfirmDirectPlayback
        );
        assert_eq!(
            decide(&seen, Intent::LocalConfirmed),
            Action::ConditionalWrite
        );
        assert!(!decide(&seen, Intent::LocalConfirmed).release_path());
        seen.current = None;
        assert_eq!(
            decide(&seen, Intent::LocalConfirmed),
            Action::VerifyManually
        );
        seen.current = Some(record.original.clone());
        seen.owner = None;
        assert!(decide(&seen, Intent::Automatic).release_path());
        assert!(e.blocked());
        e.clear_local();
        assert_eq!(decide(&seen, Intent::Automatic), Action::OriginalObserved);
        e.stop();
        assert_eq!(decide(&seen, Intent::Automatic), Action::OriginalObserved);
    }
}

#[test]
fn no_writes_without_matching_owner_user_history_scope_and_access() {
    use Action::*;
    let expected = [
        ForeignOwner,
        ForeignOwner,
        VerifyManually,
        VerifyManually,
        VerifyManually,
        PreserveUserChoice,
        PreserveUserChoice,
        VerifyManually,
        VerifyManually,
        ReconnectOriginal,
        OpenSystemSettings,
        VerifyManually,
    ];
    for (n, expected) in expected.into_iter().enumerate() {
        let (mut r, mut s) = snapshot(Scope::Media);
        let mut session = r.owner.clone();
        match n {
            0 => session = id("new"),
            1 => s.owner = Some(id("other")),
            2 => s.owner = None,
            3 => s.user_revision = None,
            4 => s.user_revision = Some(16),
            5 => s.user_revision = Some(18),
            6 => s.current = Some(Destination::Endpoint(id("user"))),
            7 => s.current = None,
            8 => s.scope = Scope::Communications,
            9 => s.original_available = false,
            10 => s.reliable_write = false,
            _ => r.original = Destination::Endpoint(r.written.clone()),
        }
        let action = r.decide(&session, &s, &Emergency::default(), Intent::LocalConfirmed);
        assert_eq!(action, expected);
        assert!(!action.release_path());
        assert!(!action.guidance().is_empty());
    }
}

#[test]
fn independent_scope_results_and_app_follow_system() {
    let (mut app, mut observed) = snapshot(Scope::App(id("player")));
    app.original = Destination::FollowSystem;
    app.validate().unwrap();
    let (mut media, mut media_seen) = snapshot(Scope::Media);
    let (comm, mut comm_seen) = snapshot(Scope::Communications);
    media_seen.current = Some(media.original.clone());
    comm_seen.user_revision = Some(18);
    let e = Emergency::default();
    let decide = |r: &Record, s: &Observation| r.decide(&r.owner, s, &e, Intent::Automatic);
    assert_eq!(decide(&app, &observed), Action::ConditionalWrite);
    assert_eq!(decide(&media, &media_seen), Action::OriginalObserved);
    assert_eq!(decide(&comm, &comm_seen), Action::PreserveUserChoice);
    observed.current = Some(Destination::FollowSystem);
    assert!(decide(&app, &observed).release_path());
    media.original = Destination::FollowSystem;
    assert!(media.validate().is_err());
}
