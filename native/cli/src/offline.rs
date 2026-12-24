use crate::args::Options;
use crate::error::{from_code, CliError, CliResult};
use std::process::{Command, Stdio};
use std::time::{Duration, Instant};

pub fn run(o: &Options) -> CliResult<i32> {
    if o.args().len() != 2
        || o.args()
            .iter()
            .any(|p| p.trim().is_empty() || p.starts_with('-'))
        || o.strength
            .as_deref()
            .is_some_and(|s| o.preset.is_none() || !matches!(s, "light" | "standard" | "strong"))
        || o.params.iter().any(|s| {
            !s.split_once('=')
                .is_some_and(|(k, v)| !k.is_empty() && !v.is_empty())
        })
    {
        return Err(CliError::new(
            "INVALID_PARAM",
            "请检查输入、输出、预设强度和参数，详见 --help",
        ));
    }
    let failure = || {
        CliError::new(
            "INTERNAL",
            "无法启动或等待 Studio 离线助手，请检查 Node 和 offline-render.mjs",
        )
    };
    let exe = std::env::current_exe().map_err(|_| failure())?;
    let dir = exe.parent().ok_or_else(failure)?;
    let helper = dir.join("offline-render.mjs");
    let node = dir.join("node.exe");
    let mut cmd = if helper.exists() || node.exists() {
        if !helper.is_file() || !node.is_file() {
            return Err(failure());
        }
        let mut cmd = Command::new(node);
        cmd.arg(helper);
        cmd
    } else {
        let mut cmd = Command::new("node");
        cmd.args(["--import", "tsx", "scripts/live/offline-render.mjs"]);
        cmd
    };
    cmd.args(&o.positionals).stdin(Stdio::null());
    for (flag, value) in [
        ("--preset", &o.preset),
        ("--strength", &o.strength),
        ("--params-out", &o.params_out),
    ] {
        if let Some(v) = value {
            cmd.arg(flag).arg(v);
        }
    }
    if let Some(depth) = o.bit_depth {
        cmd.arg("--bit-depth").arg(depth.to_string());
    }
    for param in &o.params {
        cmd.arg("--param").arg(param);
    }
    if o.json {
        cmd.arg("--json");
    }
    // 继承标准流，避免管道填满阻塞。离线任务超时终止并回收，不重跑文件写入。
    let end = Instant::now() + o.timeout();
    let mut child = cmd.spawn().map_err(|_| failure())?;
    loop {
        match child.try_wait() {
            Ok(Some(status)) => {
                return Ok(status.code().filter(|c| (0..=6).contains(c)).unwrap_or(1))
            }
            Ok(None) if Instant::now() < end => std::thread::sleep(Duration::from_millis(5)),
            result => {
                let _ = child.kill();
                child.wait().map_err(|_| failure())?;
                return Err(if result.is_err() {
                    failure()
                } else {
                    from_code("TIMEOUT", Some("离线处理未确认完成"))
                });
            }
        }
    }
}
