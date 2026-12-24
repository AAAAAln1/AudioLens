use std::ffi::OsString;

const INVALID: &str = "参数无效或重复，请使用 --help";
const PAIR: &str = "双工模式必须同时指定两个不同的端点，每个标识为 64 位小写十六进制";

pub(crate) enum Action {
    Help,
    CheckEnv,
    Launch(Launch),
}

pub(crate) struct Launch {
    pub(crate) no_open: bool,
    duplex: Option<Duplex>,
}

struct Duplex {
    input: String,
    output: String,
    short: bool,
    background: bool,
}

fn endpoint(value: Option<OsString>) -> Result<String, &'static str> {
    value
        .and_then(|arg| arg.into_string().ok())
        .filter(|id| id.len() == 64 && id.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f')))
        .ok_or(PAIR)
}

pub(crate) fn parse(args: Vec<OsString>) -> Result<Action, &'static str> {
    match args.as_slice() {
        [arg] if arg == "--help" || arg == "-h" => return Ok(Action::Help),
        [arg] if arg == "--check-env" || arg == "--check" => return Ok(Action::CheckEnv),
        _ => {}
    }
    let (mut input, mut output) = (None, None);
    let (mut no_open, mut short, mut background) = (false, false, false);
    let mut args = args.into_iter();
    while let Some(arg) = args.next() {
        match arg.to_str() {
            Some("--input") if input.is_none() => input = Some(endpoint(args.next())?),
            Some("--output") if output.is_none() => output = Some(endpoint(args.next())?),
            Some("--short") if !short => short = true,
            Some("--background-capture") if !background => background = true,
            Some("--no-open") if !no_open => no_open = true,
            _ => return Err(INVALID),
        }
    }
    // 只有完整端点对才能请求采集；选项本身不构成授权。
    let duplex = match (input, output) {
        (None, None) if !short && !background => None,
        (Some(input), Some(output)) if input != output => Some(Duplex {
            input,
            output,
            short,
            background,
        }),
        _ => return Err(PAIR),
    };
    Ok(Action::Launch(Launch { no_open, duplex }))
}

impl Launch {
    // 与 native-host 的 quick 分支一致：不传端点即使用 Windows 本机确认。
    pub(crate) fn dialogs(&self) -> bool {
        self.duplex.is_none()
    }

    pub(crate) fn check_isolated(&self) -> Result<(), &'static str> {
        if !self.no_open || self.duplex.is_some() {
            return Err("隔离检查仅支持 --no-open");
        }
        Ok(())
    }

    pub(crate) fn check_existing(&self) -> Result<(), &'static str> {
        if self.duplex.is_some() {
            return Err("已有实例正在启动或运行，不能切换端点，请先退出已有实例再重新启动");
        }
        Ok(())
    }

    // 只重建已验证的宿主参数，不转发原始命令行。
    pub(crate) fn host_args(&self) -> Vec<&str> {
        let mut args = Vec::new();
        if self.no_open {
            args.push("--no-open");
        }
        if let Some(pair) = &self.duplex {
            args.extend([
                "--input",
                pair.input.as_str(),
                "--output",
                pair.output.as_str(),
            ]);
            if pair.short {
                args.push("--short");
            }
            if pair.background {
                args.push("--background-capture");
            }
        }
        args
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const A: &str = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";
    const B: &str = "abcdef0123456789abcdef0123456789abcdef0123456789abcdef0123456789";

    fn action(args: &[&str]) -> Result<Action, &'static str> {
        parse(args.iter().map(OsString::from).collect())
    }

    fn launch(args: &[&str]) -> Launch {
        match action(args).unwrap() {
            Action::Launch(options) => options,
            _ => panic!("应为启动模式"),
        }
    }

    #[test]
    fn silent_defaults_and_isolation() {
        let default = launch(&[]);
        assert!(default.dialogs());
        assert!(default.host_args().is_empty());
        assert!(default.check_existing().is_ok());
        assert!(default.check_isolated().is_err());
        let silent = launch(&["--no-open"]);
        assert!(silent.dialogs());
        assert_eq!(silent.host_args(), ["--no-open"]);
        assert!(silent.check_existing().is_ok());
        assert!(silent.check_isolated().is_ok());
    }

    #[test]
    fn exclusive_actions() {
        assert!(matches!(action(&["--help"]), Ok(Action::Help)));
        assert!(matches!(action(&["-h"]), Ok(Action::Help)));
        assert!(matches!(action(&["--check-env"]), Ok(Action::CheckEnv)));
        assert!(matches!(action(&["--check"]), Ok(Action::CheckEnv)));
        for flag in ["--help", "-h", "--check-env", "--check"] {
            assert!(action(&[flag, "--no-open"]).is_err());
            assert!(action(&["--input", A, "--output", B, flag]).is_err());
        }
    }

    #[test]
    fn duplex_flags_are_independent_and_require_new_instance() {
        for mask in 0..8 {
            let mut args = vec!["--output", B, "--input", A];
            let mut expected = vec!["--input", A, "--output", B];
            if mask & 1 != 0 {
                args.push("--no-open");
                expected.insert(0, "--no-open");
            }
            for (bit, flag) in [(2, "--short"), (4, "--background-capture")] {
                if mask & bit != 0 {
                    args.insert(0, flag);
                    expected.push(flag);
                }
            }
            let options = launch(&args);
            assert!(!options.dialogs());
            assert_eq!(options.host_args(), expected);
            assert!(options.check_existing().is_err());
            assert!(options.check_isolated().is_err());
        }
    }

    #[test]
    fn reject_missing_or_equal_endpoints() {
        for args in [
            vec!["--short"],
            vec!["--no-open", "--background-capture"],
            vec!["--input", A],
            vec!["--output", B],
            vec!["--input", A, "--output"],
            vec!["--input", "--output", B],
            vec!["--input", A, "--output", A],
        ] {
            assert!(action(&args).is_err());
        }
    }

    #[test]
    fn reject_invalid_values_without_echoing() {
        for value in [
            "",
            &A[..63],
            &format!("{A}0"),
            &A.to_uppercase(),
            &"g".repeat(64),
            &"é".repeat(32),
            r"\\server\share",
            "https://localhost",
            "--inspect",
        ] {
            assert_eq!(action(&["--input", value, "--output", B]).err(), Some(PAIR));
            assert_eq!(action(&["--input", A, "--output", value]).err(), Some(PAIR));
        }
    }

    #[test]
    fn reject_duplicate_and_non_whitelisted_options() {
        for flag in ["--no-open", "--short", "--background-capture"] {
            assert!(action(&[flag, "--input", A, "--output", B, flag]).is_err());
        }
        for flag in ["--input", "--output"] {
            assert!(action(&["--input", A, "--output", B, flag, A]).is_err());
        }
        for flag in [
            "--Input",
            "--SHORT",
            "--NO-OPEN",
            "--input=x",
            "--inspect",
            "--require",
            "--result-dir",
            "--dist",
            "--pipe",
            "--no-ipc",
            "--studio-gateway",
            "--",
            "secret",
        ] {
            assert_eq!(
                action(&["--input", A, "--output", B, flag]).err(),
                Some(INVALID)
            );
        }
    }
}
