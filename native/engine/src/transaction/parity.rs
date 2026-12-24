use super::*;
use serde_json::json;

fn cases() -> Value {
    serde_json::from_str(include_str!("../../../../tests/contract/live/parity.json")).unwrap()
}

fn samples() -> Value {
    serde_json::from_str(include_str!("../../../../contracts/live/samples.v1.json")).unwrap()
}

fn store() -> TransactionStore {
    let mut s =
        TransactionStore::with_audio_config("s1", 2, "mic1", 48000, defaults().unwrap()).unwrap();
    s.revision = 17;
    s
}

#[test]
fn shared_rejections_are_atomic() {
    let mut s = store();
    let before = s.values.clone();
    let cases = cases();
    let base = &samples()["prepare"]["request"];
    for (key, expected) in [
        ("invalid", Fault::InvalidParam),
        ("invalidEdits", Fault::InvalidParam),
        ("conflicts", Fault::RevisionConflict),
    ] {
        for change in cases[key].as_array().unwrap() {
            let mut raw = base.clone();
            if key == "invalidEdits" {
                raw["args"]["edits"]
                    .as_array_mut()
                    .unwrap()
                    .push(change.clone());
                raw["baseRevision"] = json!(16);
            } else {
                raw.as_object_mut()
                    .unwrap()
                    .extend(change.as_object().unwrap().clone());
            }
            let result = serde_json::from_value(raw)
                .map_err(|_| Fault::InvalidParam)
                .and_then(|cmd| s.prepare(cmd));
            assert_eq!(result.unwrap_err(), expected, "{change}");
            assert!(s.pending.is_none() && s.cache.is_empty() && s.cache_order.is_empty());
            assert_eq!((s.revision, s.last_frame, &s.values), (17, 0, &before));
        }
    }
}

#[test]
fn retries_share_one_stage_and_one_commit() {
    let mut s = store();
    let mut cmd: Command = serde_json::from_value(samples()["prepare"]["request"].take()).unwrap();
    cmd.args.edits[0].value = -0.0;
    let retry: Command = serde_json::from_value(cases()["retry"].take()).unwrap();
    assert_eq!(
        s.prepare_with(cmd.clone(), |_, _| Err(Fault::DeviceLost)),
        Err(Fault::DeviceLost)
    );
    assert!(s.pending.is_none() && s.cache.is_empty());
    let accepted = s.prepare(cmd.clone()).unwrap();
    assert_eq!(
        s.prepare_with(retry.clone(), |_, _| panic!()).unwrap(),
        accepted
    );
    cmd.epoch = 3;
    assert_eq!(s.prepare(cmd), Err(Fault::InvalidParam));
    assert_eq!(s.revision, 17);
    let applied = s.apply_audio_block(&retry.request_id, u64::MAX).unwrap();
    assert!(applied.effective_values["input.gainDb"].is_sign_positive());
    assert_eq!(
        s.prepare(retry).unwrap(),
        TransactionReceipt::Applied(applied)
    );
    assert_eq!(s.revision, 18);
}

#[test]
fn shared_frame_and_receipt_boundaries() {
    let cases = cases();
    let mut applied = samples()["apply"]["response"].take();
    let mut event = json!({"sequence":1,"epoch":2,"kind":"state","revision":18,"payload":{}});
    for (key, valid) in [("frames", true), ("invalidFrames", false)] {
        for frame in cases[key].as_array().unwrap() {
            applied["appliedFrame"] = frame.clone();
            event["frame"] = frame.clone();
            assert_eq!(
                serde_json::from_value::<AppliedReceipt>(applied.clone()).is_ok(),
                valid,
                "{frame}"
            );
            assert_eq!(
                serde_json::from_value::<Event>(event.clone()).is_ok(),
                valid,
                "{frame}"
            );
        }
    }
    for mut receipt in [
        samples()["prepare"]["response"].take(),
        samples()["apply"]["response"].take(),
    ] {
        for (key, value) in [
            ("extra", json!(true)),
            ("epoch", json!(MAX_SAFE + 1)),
            ("requestId", json!("!")),
            ("status", json!("other")),
            ("effectiveValues", json!({"missing":1})),
        ] {
            let mut invalid = receipt.clone();
            invalid[key] = value;
            assert!(serde_json::from_value::<TransactionReceipt>(invalid).is_err());
        }
        receipt["epoch"] = json!(MAX_SAFE);
        assert!(serde_json::from_value::<TransactionReceipt>(receipt).is_ok());
    }
}

#[test]
fn last_safe_revision_and_unicode_limits() {
    let session = "𠮷".repeat(128);
    let channel = "𠮷".repeat(80);
    assert!(TransactionStore::new(&session, MAX_SAFE + 1, BTreeMap::new()).is_err());
    assert!(TransactionStore::new(format!("{session}x"), 1, BTreeMap::new()).is_err());
    assert!(TransactionStore::with_audio_config(
        &session,
        1,
        format!("{channel}x"),
        48000,
        BTreeMap::new()
    )
    .is_err());
    let mut s =
        TransactionStore::with_audio_config(&session, MAX_SAFE, &channel, 48000, BTreeMap::new())
            .unwrap();
    s.revision = MAX_SAFE - 1;
    let mut cmd: Command = serde_json::from_value(cases()["retry"].take()).unwrap();
    cmd.request_id = "a".repeat(80);
    cmd.session_id = session;
    cmd.args.edits[0].channel_id = channel;
    cmd.base_revision = s.revision;
    cmd.epoch = MAX_SAFE;
    s.prepare(cmd.clone()).unwrap();
    let receipt = s.apply_audio_block(&cmd.request_id, 1).unwrap();
    assert_eq!(receipt.revision, MAX_SAFE);
    assert_eq!(
        s.prepare(cmd.clone()).unwrap(),
        TransactionReceipt::Applied(receipt)
    );
    cmd.request_id = "next".into();
    cmd.base_revision = MAX_SAFE;
    assert_eq!(
        s.prepare_with(cmd, |_, _| panic!()),
        Err(Fault::RevisionConflict)
    );
    assert!(s.pending.is_none());
}
