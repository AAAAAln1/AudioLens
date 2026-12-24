use audiolens_engine::{routing::*, Fault, Result};

fn id(key: &str) -> Id {
    Id::new(key).unwrap()
}
fn rev(key: &str) -> Revision {
    Revision {
        key: id(key),
        revision: 7,
    }
}
fn output(key: &str) -> Output {
    Output {
        id: id(key),
        stable_hint: Some(id("same-hint")),
        kind: Kind::PhysicalRender,
        available: true,
        mix: Some(Mix {
            rate: 48000,
            channels: 2,
            mask: Some(3),
        }),
    }
}
fn binding(key: &str) -> Binding {
    Binding {
        preset: Some(rev(key)),
        compensation: Some(rev(&format!("eq-{key}"))),
        draft: Some(rev(&format!("draft-{key}"))),
    }
}
fn bus() -> Bus {
    Bus::new(Preferences::default(), rev("initial"), 0)
}
fn check(d: &Output, old: Option<Ticket>) -> Check<'_> {
    Check {
        output: d,
        roles_verified: true,
        old_live: old.map(|t| (t, 1024)),
        headroom_db: 0.5,
    }
}
fn receipt(target: Target) -> Applied {
    Applied {
        target,
        frame: 1 << 54,
        system_muted: Some(false),
        mute_sequence: 0,
    }
}
fn open(b: &mut Bus, d: &Output, t: Ticket) -> Result<()> {
    let old = b.active().map(|a| a.stream);
    let plan = b.preflight(t, check(d, old), 20)?;
    b.applied(t, receipt(plan))
}
fn select(b: &mut Bus, d: &Output) -> Ticket {
    let t = b.select_local(d, None, 10).unwrap();
    open(b, d, t).unwrap();
    t
}

#[test]
fn opaque_keys_do_not_rebind_even_with_same_stable_hint() {
    let a = output(" A ");
    let b = output(" a ");
    assert_ne!(a.id, b.id);
    assert_ne!(a.id.short(), b.id.short());
    assert!(!format!("{:?}", a.id).contains(" A "));
    assert!(Id::new("").is_err());
    assert!(Id::new("A\0").is_err());
    let mut p = Preferences::default();
    p.confirm(&a).unwrap();
    p.bind(&a.id, binding("A")).unwrap();
    assert_eq!(p.associations(&b), [&a.id]);
    assert_eq!(p.binding(&b.id), Err(Fault::ApprovalRequired));
    assert_eq!(
        p.prioritize(Some(vec![b.id.clone()])),
        Err(Fault::ApprovalRequired)
    );
    assert_eq!(
        p.prioritize(Some(vec![a.id.clone(); 2])),
        Err(Fault::InvalidParam)
    );
    p.confirm(&b).unwrap();
    assert_eq!(p.binding(&b.id).unwrap(), &Binding::default());
}

#[test]
fn priority_is_advisory_and_last_selection_survives_restart() {
    let a = output("bt");
    let b = output("hdmi");
    let mut r = bus();
    select(&mut r, &a);
    select(&mut r, &b);
    r.prioritize(Some(vec![a.id.clone(), b.id.clone()]))
        .unwrap();
    let devices = [b.clone(), a.clone()];
    assert_eq!(r.candidate(&devices), Some(b.id.clone()));
    assert_eq!(r.candidate(std::slice::from_ref(&a)), None);
    r.unpin();
    assert_eq!(r.candidate(&devices), Some(a.id.clone()));
    assert_eq!(r.active().unwrap().target.id, b.id);
    assert_eq!(r.candidate(std::slice::from_ref(&b)), None);
    r.prioritize(None).unwrap();
    let saved = serde_json::to_string(r.preferences()).unwrap();
    let mut cold = Bus::new(serde_json::from_str(&saved).unwrap(), rev("music"), 9);
    assert_eq!(cold.desired(), Some(&b.id));
    assert!(cold.active().is_none());
    assert_eq!(cold.candidate(&devices), Some(b.id.clone()));
    let t = cold.retry(None).unwrap();
    assert_eq!(cold.times().confirmed_us, None);
    open(&mut cold, &b, t).unwrap();
    assert_eq!(cold.active().unwrap().epoch, 10);
    cold.forget(&b.id);
    assert!(cold.active().is_none());
    assert_eq!(cold.desired(), None);
    assert_eq!(cold.retry(None), Err(Fault::ApprovalRequired));
    assert!(cold.preferences().binding(&b.id).is_err());
}

#[test]
fn atomic_binding_and_unbound_content_fallback() {
    let mut r = bus();
    let a = output("one");
    let b = output("two");
    let t = r.select_local(&a, Some(binding("a")), 1).unwrap();
    open(&mut r, &a, t).unwrap();
    let previous = r.active().unwrap().clone();
    let t2 = r.select_local(&b, Some(binding("b")), 2).unwrap();
    let plan = r.preflight(t2, check(&b, Some(t)), 20).unwrap();
    assert_eq!(r.active(), Some(&previous));
    assert_eq!(r.desired(), Some(&b.id));
    r.applied(t2, receipt(plan)).unwrap();
    let active = &r.active().unwrap().target;
    assert_eq!(active.content, rev("b"));
    assert_eq!(active.compensation, Some(rev("eq-b")));
    assert_eq!(active.draft, Some(rev("draft-b")));
    select(&mut r, &output("unbound"));
    let current = &r.active().unwrap().target;
    assert_eq!(current.content, rev("b"));
    assert!(current.compensation.is_none());
    select(&mut r, &a);
    assert_eq!(r.active().unwrap().target, previous.target);
}

#[test]
fn preflight_and_open_failure_require_live_old_stream() {
    for live in [true, false] {
        for fault in 0..9 {
            let mut r = bus();
            let old = select(&mut r, &output("old"));
            let mut d = output("new");
            let t = r.select_local(&d, None, 10).unwrap();
            let prior = live.then_some(old);
            match fault {
                0 => d.mix = None,
                1 => d.mix.as_mut().unwrap().rate = 32000,
                2 => d.available = false,
                3 => d.kind = Kind::VirtualRender,
                _ => (),
            }
            let mut c = check(&d, prior);
            match fault {
                4 => c.roles_verified = false,
                5 => c.headroom_db = f32::NAN,
                6 => c.headroom_db = -0.1,
                7 => c.headroom_db = f32::INFINITY,
                _ => (),
            }
            let plan = r.preflight(t, c, 20);
            if fault == 8 {
                plan.unwrap();
                r.reject(t, prior.map(|s| (s, 1010))).unwrap();
            } else {
                assert!(plan.is_err());
            }
            assert_eq!(r.active().map(|a| a.stream), prior);
            assert_eq!(r.pending(), None);
            assert_eq!(r.blocked(&Emergency::default()), !live);
            assert_eq!(r.desired(), Some(&d.id));
        }
    }
}

#[test]
fn virtual_unknown_capture_or_unsupported_never_becomes_final_output() {
    let mut r = bus();
    let mut d = output("default");
    select(&mut r, &d);
    for kind in [
        Kind::VirtualRender,
        Kind::VirtualCapture,
        Kind::PhysicalCapture,
        Kind::Unknown,
    ] {
        d.kind = kind;
        assert_eq!(r.candidate(std::slice::from_ref(&d)), None);
        assert!(r.select_local(&d, None, 20).is_err());
    }
    d.kind = Kind::PhysicalRender;
    d.mix = None;
    assert_eq!(r.candidate(&[d]), None);
}

#[test]
fn late_success_failure_and_cross_bus_receipts_are_inert() {
    let mut r = bus();
    let mut monitor = bus();
    let d = output("headphones");
    let t = r.select_local(&d, None, 1).unwrap();
    let plan = r.preflight(t, check(&d, None), 2).unwrap();
    let other = select(&mut monitor, &d);
    let new = select(&mut r, &output("manual"));
    for stale in [t, other] {
        assert_eq!(
            r.applied(stale, receipt(plan.clone())),
            Err(Fault::RevisionConflict)
        );
        assert_eq!(r.reject(stale, None), Err(Fault::RevisionConflict));
        assert!(!r.invalidate(stale, 4, 5, 0));
    }
    assert_eq!(r.active().unwrap().stream, new);
}

#[test]
fn reconnect_coalesces_events_and_never_opens_speakers() {
    for _ in 0..30 {
        let mut r = bus();
        let mut d = output("HDMI");
        let old = select(&mut r, &d);
        let emergency = Emergency::default();
        assert!(r.invalidate(old, 100, 101, 4096));
        assert!(r.blocked(&emergency));
        let t = r.retry(None).unwrap();
        assert_eq!(r.retry(None), Ok(t));
        assert!(!r.invalidate(old, 120, 121, 5000));
        assert_eq!(r.candidate(&[output("speaker")]), None);
        assert_eq!(
            r.preflight(t, check(&output("speaker"), None), 125),
            Err(Fault::ApprovalRequired)
        );
        let t = r.retry(None).unwrap();
        d.mix.as_mut().unwrap().rate = 96000;
        let plan = r.preflight(t, check(&d, None), 140).unwrap();
        assert!(r.invalidate(t, 150, 151, 0));
        assert!(r.applied(t, receipt(plan)).is_err());
        let t = r.retry(Some(160)).unwrap();
        let plan = r.preflight(t, check(&d, None), 170).unwrap();
        r.applied(t, receipt(plan.clone())).unwrap();
        assert!(r.applied(t, receipt(plan)).is_err());
        assert!(r.retry(None).is_err());
        assert!(!r.invalidate(old, 190, 191, 0));
        assert_eq!(r.active().unwrap().epoch, 2);
        assert_eq!(r.active().unwrap().target.mix.rate, 96000);
        assert_eq!(r.times().first_frame, None);
        r.first_frame(t, (1 << 54) + 1, &emergency).unwrap();
        assert_eq!(
            r.times(),
            &RecoveryTimes {
                first_fault_us: Some(100),
                failed_stream: Some(old),
                muted_us: Some(101),
                old_position: Some(4096),
                confirmed_us: Some(160),
                available_us: Some(170),
                first_frame: Some((1 << 54) + 1)
            }
        );
    }
}

#[test]
fn mismatch_or_missing_readback_cannot_publish() {
    for scenario in 0..5 {
        let mut r = bus();
        let d = output("USB");
        let t = r.select_local(&d, None, 1).unwrap();
        let mut a = receipt(r.preflight(t, check(&d, None), 2).unwrap());
        match scenario {
            0 => a.target.id = id("other"),
            1 => a.target.mix.channels = 1,
            2 => a.target.content.revision += 1,
            3 => a.target.compensation = Some(rev("wrong")),
            _ => a.system_muted = None,
        }
        assert!(r.applied(t, a).is_err());
        assert!(r.active().is_none());
        assert!(r.pending().is_none());
    }
}

#[test]
fn bypass_and_mute_are_independent_across_streams() {
    let mut r = bus();
    let d = output("USB");
    let first = select(&mut r, &d);
    let e = Emergency::default();
    r.set_bypass(false);
    r.set_user_mute(true);
    e.stop();
    r.set_bypass(true);
    assert_eq!(r.active().unwrap().stream, first);
    assert!(r.bypassed());
    let second = select(&mut r, &output("Bluetooth"));
    assert!(r.user_muted());
    assert!(r.first_frame(second, 1 << 54, &e).is_err());
    e.clear_local();
    assert!(r.blocked(&e));
    r.observe_mute(second, 2, Some(true)).unwrap();
    r.set_user_mute(false);
    assert!(r.observe_mute(first, 3, Some(false)).is_err());
    assert!(r.observe_mute(second, 1, Some(false)).is_err());
    assert!(r.blocked(&e));
    r.observe_mute(second, 3, None).unwrap();
    assert!(r.blocked(&e));
    r.observe_mute(second, 4, Some(false)).unwrap();
    assert!(!r.blocked(&e));
}

#[test]
fn notification_order_preserves_earliest_failure_and_newer_manual_selection() {
    for reversed in [true, false] {
        for _ in 0..30 {
            let mut r = bus();
            let a = output("A");
            let b = output("B");
            let old = select(&mut r, &a);
            assert!(r.candidate(&[a.clone(), a.clone()]).is_none());
            let t = r.select_local(&b, None, 50).unwrap();
            let plan = r.preflight(t, check(&b, Some(old)), 60).unwrap();
            let (first, second) = if reversed { (75, 70) } else { (70, 75) };
            assert!(r.invalidate(old, first, 80, first * 2));
            assert!(!r.invalidate(old, second, 85, second * 2));
            assert_eq!(r.times().first_fault_us, Some(70));
            assert_eq!(r.times().old_position, Some(140));
            assert_eq!(r.pending(), Some(t));
            assert!(r.active().is_none());
            r.applied(t, receipt(plan)).unwrap();
            assert_eq!(r.active().unwrap().target.id, b.id);
            assert!(!r.invalidate(old, 61, 90, 0));
            assert_eq!(r.times().first_fault_us, Some(70));
        }
    }
}

#[test]
fn opening_readback_supersedes_queued_unmute_and_other_bus_stays_live() {
    let mut r = bus();
    let mut monitor = bus();
    let d = output("BT");
    let e = Emergency::default();
    select(&mut monitor, &output("monitor"));
    let t = r.select_local(&d, None, 1).unwrap();
    let mut a = receipt(r.preflight(t, check(&d, None), 2).unwrap());
    a.system_muted = Some(true);
    a.mute_sequence = 10;
    r.applied(t, a).unwrap();
    assert!(r.observe_mute(t, 9, Some(false)).is_err());
    assert!(r.blocked(&e));
    assert!(!monitor.blocked(&e));
    e.stop();
    assert!(monitor.blocked(&e));
    assert!(r.blocked(&e));
    r.invalidate(t, 3, 4, 100);
    e.clear_local();
    assert!(r.blocked(&e));
    assert!(!monitor.blocked(&e));
}

#[test]
fn format_change_cancels_pending_same_endpoint_and_old_preflight_is_harmless() {
    let mut r = bus();
    let mut d = output("USB");
    let old = select(&mut r, &d);
    let t = r.select_local(&d, None, 30).unwrap();
    assert!(r.invalidate(old, 40, 41, 200));
    let next = r.retry(None).unwrap();
    assert_ne!(next, t);
    assert_eq!(
        r.preflight(t, check(&d, None), 42),
        Err(Fault::RevisionConflict)
    );
    d.mix.as_mut().unwrap().rate = 44100;
    let target = r.preflight(next, check(&d, None), 43).unwrap();
    assert_eq!(
        r.preflight(next, check(&d, None), 44),
        Err(Fault::RevisionConflict)
    );
    r.applied(next, receipt(target)).unwrap();
    assert_eq!(r.active().unwrap().target.mix.rate, 44100);
}
