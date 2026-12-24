use super::*;
use serde_json::json;
use std::io::{BufRead, BufReader};
use std::process::{Command, Stdio};

#[test]
fn loopback_capture_does_not_imply_mic_recording_or_audibility() {
    let mut s = json!({"serverPid":12,"enginePid":34,"active":true,"snapshot":{
        "state":"running","mode":"loopback","inputId":"private-a","outputId":"private-a",
        "outputSuppressed":true,"micId":null,"micGainDb":6,"emergency":false,
        "recording":"off","params":{"mute":0}
    }});
    assert_eq!(
        summary(&s, 12).unwrap(),
        "运行中 · 处理路径未静音 · 回环采集中 · 未录制 · 处理声不输出 · 原声仍由原应用输出"
    );
    s["snapshot"]["outputId"] = json!("private-b");
    s["snapshot"]["outputSuppressed"] = json!(false);
    s["snapshot"]["micId"] = json!("private-mic");
    s["snapshot"]["recording"] = json!("active");
    s["snapshot"]["emergency"] = json!(true);
    assert_eq!(summary(&s, 12).unwrap(),
        "运行中 · 处理路径紧急静音 · 回环采集中 · 麦克风已开启并混入 · 录制中 · 处理声目标为第二端点 · 原声仍由原应用输出");
    s["snapshot"]["state"] = json!("ready");
    s["snapshot"]["recording"] = json!("paused");
    let text = summary(&s, 12).unwrap();
    assert!(text.contains("回环采集未知 · 录制暂停 · 处理声输出未知"));
    assert!(!text.contains("麦克风"));
}

#[test]
fn real_snapshot_fields_stay_independent() {
    let mut s = json!({"serverPid":12,"enginePid":34,"active":true,"snapshot":{
        "state":"running","mode":"silence","inputId":null,"emergency":false,"recording":"off","params":{"mute":0.0}
    }});
    assert_eq!(
        summary(&s, 12).unwrap(),
        "运行中 · 数字静音 · 未采集 · 未录制"
    );
    s["snapshot"]["mode"] = json!("monitor");
    s["snapshot"]["inputId"] = json!("private-device");
    assert_eq!(
        summary(&s, 12).unwrap(),
        "运行中 · 未静音 · 采集中 · 未录制"
    );
    s["snapshot"]["params"]["mute"] = json!(1.0);
    assert!(summary(&s, 12).unwrap().contains("通道静音"));
    s["snapshot"]["emergency"] = json!(true);
    for (key, text) in [
        ("active", "录制中"),
        ("arming", "准备录制"),
        ("paused", "录制暂停"),
        ("finalizing", "录制收尾中"),
        ("recoverable", "录制待恢复"),
        ("other", "录制未知"),
    ] {
        s["snapshot"]["recording"] = json!(key);
        assert_eq!(
            summary(&s, 12).unwrap(),
            format!("运行中 · 紧急静音 · 采集中 · {text}")
        );
    }
    s["snapshot"] = json!({"state":"running"});
    assert_eq!(
        summary(&s, 12).unwrap(),
        "运行中 · 静音未知 · 采集未知 · 录制未知"
    );
    assert!(summary(&s, 11).is_err());
    s["active"] = json!(false);
    assert!(summary(&s, 12).is_err());
    assert!(summary(&json!({"serverPid":12,"active":false}), 12).is_err());
}

#[test]
fn playback_separates_transport_mute_capture_and_recording() {
    let mut s = json!({"serverPid":12,"enginePid":34,"active":true,"snapshot":{
        "state":"running","mode":"playback","inputId":null,"emergency":false,
        "recording":"active","params":{"mute":0},"playback":{
            "state":"playing","source":"demo","outputSuppressed":true,"path":"private"}
    }});
    assert_eq!(
        summary(&s, 12).unwrap(),
        "运行中 · 未静音 · 未采集 · 录制中 · 演示音轨 · 播放中 · 播放输出已抑制"
    );
    s["snapshot"]["playback"]["source"] = json!("file");
    s["snapshot"]["playback"]["outputSuppressed"] = json!(false);
    s["snapshot"]["params"]["mute"] = json!(1);
    s["snapshot"]["recording"] = json!("paused");
    for (state, label) in [
        ("paused", "播放暂停"),
        ("ended", "播放结束"),
        ("faulted", "播放故障"),
    ] {
        s["snapshot"]["playback"]["state"] = json!(state);
        assert_eq!(
            summary(&s, 12).unwrap(),
            format!("运行中 · 通道静音 · 未采集 · 录制暂停 · 本地文件 · {label} · 播放输出未抑制")
        );
    }
    s["snapshot"]["emergency"] = json!(true);
    s["snapshot"]["inputId"] = json!("unexpected");
    s["snapshot"]["playback"] = json!({"source":"private","state":"other","outputSuppressed":0});
    assert_eq!(
        summary(&s, 12).unwrap(),
        "运行中 · 紧急静音 · 采集未知 · 录制暂停 · 来源未知 · 播放状态未知 · 播放输出未知"
    );
}

#[test]
fn no_success_for_wrong_rejected_or_queued_receipts() {
    for reply in [
        json!({"id":"emergency","ok":true,"data":{"status":"accepted","emergency":true}}),
        json!({"id":"emergency","ok":false,"data":{"status":"applied","emergency":true}}),
        json!({"id":"emergency","ok":true,"data":{"status":"applied","emergency":false}}),
        json!({"id":"other","ok":true,"data":{"status":"applied","emergency":true}}),
    ] {
        assert!(decode(Action::Mute, 1, reply.to_string().as_bytes()).is_err());
    }
    for action in [Action::Stop, Action::Quit] {
        let reply = json!({"id":action.op(),"ok":true,"data":{"state":"idle","exitCode":1}});
        assert!(decode(action, 1, reply.to_string().as_bytes()).is_err());
    }
    assert!(instance::test_pipe("AudioLens.Live.Ipc.v1").is_err());
}

#[test]
fn recording_stop_is_distinct_from_stream_shutdown() {
    let action = Action::StopRecording;
    assert_eq!(action.op(), "record");
    let shutdown = br#"{"id":"stop","ok":true,"data":{"state":"idle","exitCode":0}}"#;
    assert!(reply_data(action, shutdown).is_err());
    let status = json!({"active":true,"snapshot":{"sessionId":"s","epoch":2,"revision":5,
        "recording":"paused","recordingVersion":3,"canRecord":true}});
    let request = Recording::bind(&status, "stop", None).unwrap();
    let mut data = json!({"status":"applied","epoch":2,"revision":5,"recordingVersion":4,
        "requestId":request.fields["requestId"],"appliedFrame":"64","effectiveValues":{
        "recording":"finalizing","takeId":"take-0123456789abcdef0123456789abcdef","frames":"64"}});
    assert!(!request.confirmed(&data));
    data["effectiveValues"]["recording"] = json!("off");
    assert!(request.confirmed(&data));
    data["recordingVersion"] = json!(3);
    assert!(!request.confirmed(&data));
}

#[test]
fn guarded_node_fixture_only_controls_pinned_child() -> Result<()> {
    // 真实受限管道加内存状态机，夹具不加载音频引擎。stdin 关闭时自动清理。
    let repo = Path::new(env!("CARGO_MANIFEST_DIR"))
        .ancestors()
        .nth(2)
        .unwrap();
    let root = repo.parent().unwrap().join("_tools/node-v22.19.0-win-x64");
    let script = r#"
        import {randomBytes} from 'node:crypto';
        import {startIpc} from './scripts/live/native-ipc.mjs';
        const id = randomBytes(16).toString('hex');
        const pipe = String.raw`\\.\pipe\AudioLens.Test.${id}`;
        let stops = 0;
        const snapshot = {state:'running',mode:'monitor',inputId:'fixture',recording:'active',emergency:false,params:{mute:0}};
        const host = {pid:123,engine:{snapshot:()=>snapshot,emergency:()=>{
            snapshot.emergency = true;
            return {status:'applied',emergency:true};
        }},stopEngine(){stops++;host.pid=null;return {state:'idle',exitCode:0}}};
        const service = await startIpc({host,pipe,quitHost:async()=>{
            await service.close();
            process.exit(stops === 2 ? 0 : 1);
        }});
        process.stdin.resume().once('end',()=>process.exit(2));
        setTimeout(()=>process.exit(3),10000);
        console.log(id);
    "#;
    let mut host = Command::new(root.join("node.exe"))
        .current_dir(repo)
        .env_remove("NODE_OPTIONS")
        .env_remove("NODE_PATH")
        .args(["--input-type=module", "-e", script])
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .spawn()?;
    let mut id = String::new();
    BufReader::new(host.stdout.take().unwrap()).read_line(&mut id)?;
    let name = instance::test_pipe(id.trim())?;
    let pid = host.id();
    assert!(request(&root, &name, std::process::id(), Action::Stop).is_err());
    assert!(request(repo, &name, pid, Action::Stop).is_err());
    let call = |action| request(&root, &name, pid, action);
    assert_eq!(call(Action::Status)?, "运行中 · 未静音 · 采集中 · 录制中");
    call(Action::Mute)?;
    assert_eq!(call(Action::Status)?, "运行中 · 紧急静音 · 采集中 · 录制中");
    call(Action::Stop)?;
    assert!(call(Action::Status)?.contains("原生流未运行"));
    assert!(call(Action::Mute).is_err());
    call(Action::Quit)?;
    // Child::wait 会提前关闭 stdin，保留写端直至宿主自行结束。
    let _keep = host.stdin.take();
    assert!(host.wait()?.success());
    Ok(())
}
