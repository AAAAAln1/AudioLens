use super::{args, commands, record_protocol::Recording};
use serde_json::{json, Value};

fn parse(command: &str) -> Result<args::Options, String> {
    args::parse(
        format!(r"{command} --pipe \\.\pipe\AudioLens.Test.RecordInvalid")
            .split_whitespace()
            .map(str::to_owned),
    )
}

#[test]
fn approval_is_explicit_and_never_retryable() {
    for action in ["start", "pause", "resume", "stop"] {
        for flags in [
            "",
            "--confirm-local",
            "--confirm-local --request-approval",
            "--request-approval --retries 1",
        ] {
            let o = parse(&format!("record {action} {flags}")).unwrap();
            assert_eq!(commands::run(&o).unwrap_err().code, "APPROVAL_REQUIRED");
        }
        let cmd = format!("record {action} --request-approval");
        assert_eq!(parse(&cmd).unwrap().timeout_ms, 120_000);
        assert_eq!(
            parse(&format!("{cmd} --timeout-ms 80")).unwrap().timeout_ms,
            80
        );
    }
    for cmd in [
        "record status --request-approval",
        "record start --request-approval=true",
        "record start --request-id ../x",
        "status --request-approval",
    ] {
        assert!(parse(cmd).is_err());
    }
    let o = parse("record start --request-approval file.wav").unwrap();
    assert_eq!(commands::run(&o).unwrap_err().code, "INVALID_PARAM");
}

fn status(state: &str) -> Value {
    json!({"active":true,"snapshot":{"canRecord":true,"recording":state,"sessionId":"session",
        "epoch":5,"revision":9,"recordingVersion":2}})
}

#[test]
fn receipt_requires_applied_and_exact_binding() {
    for (action, before, after) in [
        ("start", "off", "active"),
        ("pause", "active", "paused"),
        ("resume", "paused", "active"),
        ("stop", "active", "off"),
        ("stop", "paused", "off"),
    ] {
        let request = Recording::bind(&status(before), action, Some("test_1")).unwrap();
        assert_eq!(
            request.fields,
            json!({"action":action,"requestId":"test_1","sessionId":"session",
            "epoch":5,"baseRevision":9,"recordingVersion":2})
        );
        let ok = json!({"status":"applied","requestId":"test_1","epoch":5,"revision":9,"recordingVersion":3,
            "appliedFrame":"128","effectiveValues":{"recording":after,"takeId":"take-0123456789abcdef0123456789abcdef","frames":"0"}});
        assert!(request.confirmed(&ok));
        for (key, v) in [
            ("status", json!("queued")),
            ("status", json!("accepted")),
            ("status", json!("finalizing")),
            ("epoch", json!(4)),
            ("revision", json!(10)),
            ("recordingVersion", json!(2)),
            ("requestId", json!("old")),
            ("appliedFrame", json!(128)),
            ("path", json!("private")),
        ] {
            let mut bad = ok.clone();
            bad[key] = v;
            assert!(!request.confirmed(&bad));
        }
        for (key, v) in [
            ("recording", json!("finalizing")),
            ("recording", json!(before)),
            ("frames", json!("01")),
            ("takeId", json!("take-0123456789abcdef0123456789abcdeF")),
            ("takeId", json!("../private")),
        ] {
            let mut bad = ok.clone();
            bad["effectiveValues"][key] = v;
            assert!(!request.confirmed(&bad));
        }
    }
}

#[test]
fn stale_or_incomplete_status_cannot_bind() {
    for (key, v) in [
        ("canRecord", json!(false)),
        ("epoch", json!(null)),
        ("sessionId", json!("")),
        ("revision", json!(-1)),
        ("recordingVersion", json!(-1)),
        ("recordingVersion", json!(u64::MAX)),
        ("recording", json!("finalizing")),
    ] {
        let mut s = status("active");
        s["snapshot"][key] = v;
        assert!(Recording::bind(&s, "stop", None).is_err());
    }
}

#[cfg(windows)]
#[test]
fn lost_reply_is_never_replayed() {
    use std::io::{BufRead, BufReader};
    use std::path::Path;
    use std::process::{Command, Stdio};
    let node = Path::new(env!("CARGO_MANIFEST_DIR"))
        .ancestors()
        .nth(3)
        .unwrap()
        .join("_tools/node-v22.19.0-win-x64/node.exe");
    let script = r#"
        import net from 'node:net';
        import {randomUUID} from 'node:crypto';
        import assert from 'node:assert/strict';
        const pipe = String.raw`\\.\pipe\AudioLens.Test.${randomUUID()}`;
        let n = 0;
        net.createServer(socket => {
            let line = '';
            socket.setEncoding('utf8').on('data', part => {
                line += part;
                if (!line.endsWith('\n')) return;
                const {id,...fields} = JSON.parse(line);
                if (++n === 1) {
                    assert.deepEqual(fields,{op:'status'});
                    const data = {active:true,snapshot:{canRecord:true,recording:'active',sessionId:'session',epoch:5,revision:9,recordingVersion:2}};
                    socket.end(JSON.stringify({id,ok:true,data})+'\n');
                } else {
                    assert.deepEqual(fields,{op:'record',action:'stop',requestId:'test_1',sessionId:'session',epoch:5,baseRevision:9,recordingVersion:2});
                    socket.destroy();
                }
            });
        }).listen(pipe,()=>console.log(pipe));
        process.stdin.resume().once('end',()=>process.exit(n===2 ? 0 : 1));
        setTimeout(()=>process.exit(2),10000);
    "#;
    let mut host = Command::new(node)
        .env_remove("NODE_OPTIONS")
        .env_remove("NODE_PATH")
        .args(["--input-type=module", "-e", script])
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .spawn()
        .unwrap();
    let mut pipe = String::new();
    BufReader::new(host.stdout.take().unwrap())
        .read_line(&mut pipe)
        .unwrap();
    assert!(pipe.starts_with(r"\\.\pipe\AudioLens.Test."));
    let o = args::parse(
        [
            "record",
            "stop",
            "--request-approval",
            "--request-id",
            "test_1",
            "--pipe",
            pipe.trim(),
            "--timeout-ms",
            "3000",
        ]
        .into_iter()
        .map(str::to_owned),
    )
    .unwrap();
    assert_eq!(commands::run(&o).unwrap_err().code, "DEVICE_LOST");
    assert!(host.wait().unwrap().success());
}
