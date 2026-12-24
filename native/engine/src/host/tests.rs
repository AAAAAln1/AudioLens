use super::*;
#[test]
fn loopback_requires_specific_consent_and_never_falls_back() {
    let mut args = [
        "s".into(),
        "a".repeat(64),
        "a".repeat(64),
        "silent".into(),
        "-".into(),
        "0".into(),
    ];
    assert!(matches!(
        system_route(&args, None),
        Err(Fault::PermissionDenied)
    ));
    let silent = system_route(&args, Some("system")).unwrap();
    assert!(silent.suppressed());
    assert!(validate_takeover(&silent, "1").is_err());
    args[3] = "listen".into();
    assert!(matches!(
        system_route(&args, Some("system")),
        Err(Fault::RouteCycle)
    ));
    args[1] = "b".repeat(64);
    let listen = system_route(&args, Some("system")).unwrap();
    assert!(validate_takeover(&listen, "1").is_ok());
    assert!(validate_takeover(&listen, "0").is_err());
    args[4] = "c".repeat(64);
    assert!(validate_takeover(&system_route(&args, Some("system-mic")).unwrap(), "1").is_err());
    assert!(matches!(
        system_route(&args, Some("system")),
        Err(Fault::PermissionDenied)
    ));
    assert!(!system_route(&args, Some("system-mic"))
        .unwrap()
        .suppressed());
}
#[test]
fn invalid_transaction_preserves_framing_for_subsequent_requests() {
    let mut input = b"{\"op\":\"command\",\"id\":1,\"command\":{\"invalid\":true}}\n{\"op\":\"snapshot\",\"id\":2}\n".as_slice();
    let Some(Rpc::Command { id: 1, command }) = next_line(&mut input).unwrap() else {
        panic!()
    };
    assert!(serde_json::from_value::<Command>(command).is_err());
    assert!(matches!(
        next_line(&mut input),
        Ok(Some(Rpc::Snapshot { id: 2 }))
    ));
}

#[test]
fn line_contract_rejects_truncated_oversized_or_unknown_messages() {
    for bad in [
        "{}\n",
        "{\"id\":1,\"op\":\"snapshot\"}",
        "{\"id\":1,\"op\":\"capture\"}\n",
        "{\"id\":1,\"op\":\"emergency\",\"value\":false}\n",
        "{\"id\":-1,\"op\":\"close\"}\n",
    ] {
        assert!(matches!(
            next_line(&mut bad.as_bytes()),
            Err(Fault::InvalidParam)
        ));
    }
    let large = format!(
        "{}{{\"id\":1,\"op\":\"snapshot\"}}\n",
        " ".repeat(MAX_BYTES as usize)
    );
    assert!(next_line(&mut large.as_bytes()).is_err());
    let mut input = b"{\"op\":\"snapshot\",\"id\":1}\n{\"op\":\"close\",\"id\":2}\n".as_slice();
    assert!(matches!(
        next_line(&mut input),
        Ok(Some(Rpc::Snapshot { id: 1 }))
    ));
    assert!(matches!(
        next_line(&mut input),
        Ok(Some(Rpc::Close { id: 2 }))
    ));
    assert!(matches!(next_line(&mut input), Ok(None)));
}
