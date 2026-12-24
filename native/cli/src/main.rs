mod args;
mod commands;
mod error;
mod ipc;
mod offline;
mod presets;
mod record_protocol;
mod transaction;

#[cfg(test)]
mod recording_tests;

use error::{CliError, CliResult};
use serde_json::{json, Value};
use std::io::Write;

const HELP: &str = r#"audiolens <命令> [--json] [--timeout-ms 毫秒] [--retries 0..5] [--pipe 本机管道]
  capabilities | devices | status | diagnose | stop
  scene [show | export 文件 | apply 文件]      当前通道参数场景
  route [status | check | set 输出ID | restore] 修改须在本机界面批准
  record [status]                           查看录制状态
  record start|pause|resume|stop --request-approval [--request-id 请求ID]
      仅提交请求，开始和继续须在宿主终端确认；暂停和停止无需确认。
      默认等待 120000 ms，不允许自动重试；超时后请先查询录制状态。
  param 参数ID [值]                          例如 param input.gainDb -3
  preset [list | show ID | apply ID [light|standard|strong]]
  mute [on | status] | undo | redo          解除紧急静音请使用本机界面
  watch [--after 序号] [--count 数量] [--seconds 秒]  每行一个 JSON 事件
  render|export 输入.wav 输出.wav [--preset Studio预设ID] [--strength light|standard|strong]
      [--bit-depth 16|24|32] [--param key=value 可重复] [--params-out 参数.json]
参数事务支持 --channel 通道ID 和 --request-id 请求ID。传输失败仅重试查询、订阅及原事务。
默认每次请求等待 5000 ms，不重试。超时未确认时请查询状态。
退出码 0 成功，1 内部错误，2 参数，3 权限，4 冲突，5 设备，6 超时。"#;

fn emit(value: &Value, compact: bool) -> CliResult<()> {
    let mut out = std::io::stdout().lock();
    let result = if compact {
        writeln!(out, "{value}")
    } else {
        writeln!(out, "{value:#}")
    };
    result
        .and_then(|_| out.flush())
        .map_err(|_| CliError::new("WRITE_STALL", "无法写入标准输出"))
}

fn run(argv: Vec<String>) -> CliResult<i32> {
    let opts = args::parse(argv).map_err(|e| CliError::new("INVALID_PARAM", e))?;
    if opts.help || opts.version || opts.command() == Some("help") {
        let text = if opts.version {
            env!("CARGO_PKG_VERSION")
        } else {
            HELP
        };
        if opts.json {
            emit(
                &if opts.version {
                    json!({"version":text})
                } else {
                    json!({"usage":text})
                },
                true,
            )?;
        } else {
            println!("{text}");
        }
    } else if matches!(opts.command(), Some("render" | "export")) {
        return offline::run(&opts);
    } else if let Some(value) = commands::run(&opts)? {
        emit(&value, opts.json)?;
    }
    Ok(0)
}

fn main() {
    let argv: Vec<_> = std::env::args().skip(1).collect();
    let json = argv.iter().any(|a| a == "--json");
    let code = run(argv).unwrap_or_else(|e| {
        if json {
            eprintln!(
                "{}",
                json!({"status":"error","reasonCode":e.code,"code":e.code,"message":e.message})
            );
        } else {
            eprintln!("{} {e}", e.code);
        }
        e.exit_code()
    });
    std::process::exit(code);
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn negative_and_limits() {
        let parse = |s: &str| args::parse(s.split_whitespace().map(str::to_owned));
        assert_eq!(
            parse("param bass -1.2 --json").unwrap().arg(1),
            Some("-1.2")
        );
        for s in [
            "status --pipe file",
            "watch --seconds NaN",
            "status --timeout-ms 0",
            "watch --count 0",
            "status --retries 6",
            "param bass --request-id !",
        ] {
            assert!(parse(s).is_err());
        }
        for n in [f64::NAN, f64::INFINITY, -24.1, 0.05] {
            assert!(presets::validate_value("input.gainDb", n).is_err());
        }
    }
    #[test]
    fn lossless_frame() {
        assert_eq!(ipc::frame(&json!(u64::MAX.to_string())).unwrap(), u64::MAX);
        for v in [
            json!(42),
            json!("01"),
            json!("+1"),
            json!("18446744073709551616"),
        ] {
            assert!(ipc::frame(&v).is_err());
        }
    }
}
