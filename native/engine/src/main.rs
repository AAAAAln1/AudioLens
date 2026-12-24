#[cfg(windows)]
use audiolens_engine::{
    devices::Devices,
    lifecycle::Control,
    playback::{run, Request},
    Fault, Result,
};
#[cfg(windows)]
use std::io::{self, IsTerminal, Write};
#[cfg(windows)]
mod confirm;
#[cfg(windows)]
mod control_stream;
#[cfg(windows)]
mod global;
#[cfg(windows)]
mod host;
#[cfg(windows)]
mod media_picker;

#[cfg(windows)]
fn emit(value: &impl serde::Serialize) -> Result<()> {
    let mut out = io::BufWriter::new(io::stdout().lock());
    serde_json::to_writer(&mut out, value).map_err(|_| Fault::Internal)?;
    writeln!(out)
        .and_then(|_| out.flush())
        .map_err(|_| Fault::Internal)
}

#[cfg(windows)]
fn diagnostic(args: &[String]) -> Result<()> {
    let (verb, tail) = args.split_first().ok_or(Fault::InvalidParam)?;
    if verb == "--help" {
        println!("devices [--names]\nglobal-set <session-id> <output-id> --local-authorized\nglobal-restore <session-id> --local-authorized\nsilence <seconds> [output-id]\ncontrol-silence <seconds> [output-id]\nhost-silence <session-id> [output-id]\nhost-apo <session-id> [output-id]\nrecord-fixture-silent <seconds>\nmonitor <seconds> <input-id> <output-id> [--short]");
        return Ok(());
    }
    // 本机对话框均在初始化音频设备前独立完成。
    if verb == "confirm" {
        return confirm::run(tail);
    }
    if verb == "choose-media" {
        return media_picker::choose(tail);
    }
    if matches!(verb.as_str(), "global-set" | "global-restore") {
        return global::run(verb, tail);
    }
    let devices = Devices::new()?;
    if verb == "devices" && (tail.is_empty() || tail == ["--names"]) {
        return emit(&devices.list(!tail.is_empty())?);
    }
    if verb == "host-apo" {
        return host::serve_apo(&devices, tail);
    }
    if matches!(
        verb.as_str(),
        "host-silence" | "host-monitor" | "host-media" | "host-loopback"
    ) {
        return host::serve(
            &devices,
            tail,
            verb == "host-monitor",
            verb == "host-media",
            verb == "host-loopback",
        );
    }
    let seconds = tail
        .first()
        .and_then(|s| s.parse::<u32>().ok())
        .filter(|n| (1..=660).contains(n))
        .ok_or(Fault::InvalidParam)?;
    let monitor = verb == "monitor";
    if verb == "record-fixture-silent" && tail.len() == 1 {
        let dir = std::env::current_dir().map_err(|_| Fault::PermissionDenied)?;
        if !dir
            .file_name()
            .and_then(|v| v.to_str())
            .is_some_and(|s| s.starts_with("native-record-"))
            || dir.join("take-a1").exists()
        {
            return Err(Fault::PermissionDenied);
        }
        let endpoint = devices
            .list(false)?
            .into_iter()
            .find(|d| d.kind == "audiooutput" && d.roles.contains(&"multimedia"))
            .ok_or(Fault::DeviceLost)?;
        let report = audiolens_engine::fixture::run(&devices, &endpoint.id, seconds, &dir)?;
        emit(&report)?;
        return if report["complete"] == true {
            Ok(())
        } else {
            Err(Fault::IncompleteSession)
        };
    }
    let short = tail.last().is_some_and(|s| s == "--short");
    let (input, output) = match verb.as_str() {
        "silence" | "control-silence" if tail.len() == 1 => {
            let out = devices
                .list(false)?
                .into_iter()
                .find(|e| e.kind == "audiooutput" && e.roles.contains(&"multimedia"));
            (None, out.ok_or(Fault::DeviceLost)?.id)
        }
        "silence" | "control-silence" if tail.len() == 2 && !short => (None, tail[1].clone()),
        "monitor" if tail.len() == 3 + usize::from(short) => {
            (Some(tail[1].as_str()), tail[2].clone())
        }
        _ => return Err(Fault::InvalidParam),
    };
    if verb == "control-silence" {
        return control_stream::serve(output, seconds);
    }
    let control = std::sync::Arc::new(Control::default());
    if let Some(id) = input {
        if !io::stdin().is_terminal() || !io::stderr().is_terminal() {
            return Err(Fault::PermissionDenied);
        }
        let endpoints = devices.list(true)?;
        let lookup = |key: &str, kind: &str| {
            endpoints
                .iter()
                .find(|e| e.id == key && e.kind == kind && e.reason_code.is_none())
                .ok_or(Fault::DeviceLost)
        };
        let src = lookup(id, "audioinput")?;
        let dst = lookup(&output, "audiooutput")?;
        eprintln!("将开启采集和监听 {seconds} 秒。请使用有线耳机并调低音量，避免回授。不会保存音频。\n输入 {:?} [{}]\n输出 {:?} [{}]\n确认时输入 MONITOR，其他输入取消。", src.label, &id[..12], dst.label, &output[..12]);
        let mut answer = String::new();
        io::stdin()
            .read_line(&mut answer)
            .map_err(|_| Fault::PermissionDenied)?;
        if answer.trim() != "MONITOR" {
            return Err(Fault::PermissionDenied);
        }
        eprintln!("采集和监听已获准，按回车紧急静音并停止。");
        let stop = control.clone();
        std::thread::spawn(move || {
            let _ = io::stdin().read_line(&mut String::new());
            stop.stop();
        });
    }
    let trace = run(
        &devices,
        Request {
            output: &output,
            input,
            monitor_confirmed: monitor,
            seconds,
            short,
        },
        &control,
    )?;
    emit(&trace)?;
    trace.error.map_or(Ok(()), Err)
}

#[cfg(windows)]
fn main() {
    // 非法 UTF-16 参数也只返回错误码，避免 args() 恐慌打印原始参数。
    let args = std::env::args_os()
        .skip(1)
        .map(|arg| arg.into_string().map_err(|_| Fault::InvalidParam))
        .collect::<Result<Vec<_>>>();
    if let Err(reason) = args.and_then(|args| diagnostic(&args)) {
        eprintln!("{}", serde_json::json!({"reasonCode": reason}));
        std::process::exit(reason.exit_code());
    }
}

#[cfg(not(windows))]
fn main() {
    eprintln!("WASAPI 需要 Windows");
    std::process::exit(5);
}
