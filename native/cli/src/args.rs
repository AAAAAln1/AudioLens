//! CLI 参数解析。全局选项可出现在命令前后，未知选项一律拒绝。
use std::collections::BTreeSet;

#[derive(Debug, Clone)]
pub struct Options {
    pub json: bool,
    pub help: bool,
    pub version: bool,
    pub pipe: String,
    pub timeout_ms: u64,
    pub retries: u32,
    pub request_id: Option<String>,
    pub request_approval: bool,
    pub after: Option<u64>,
    pub count: Option<usize>,
    pub seconds: Option<f64>,
    pub channel: Option<String>,
    pub params: Vec<String>,
    pub preset: Option<String>,
    pub params_out: Option<String>,
    pub bit_depth: Option<u8>,
    pub strength: Option<String>,
    pub positionals: Vec<String>,
}

pub const DEFAULT_PIPE: &str = r"\\.\pipe\AudioLens.Live.Ipc.v1";

impl Default for Options {
    fn default() -> Self {
        Self {
            json: false,
            help: false,
            version: false,
            pipe: DEFAULT_PIPE.to_string(),
            timeout_ms: 5000,
            retries: 0,
            request_id: None,
            request_approval: false,
            after: None,
            count: None,
            seconds: None,
            channel: None,
            params: Vec::new(),
            preset: None,
            params_out: None,
            bit_depth: None,
            strength: None,
            positionals: Vec::new(),
        }
    }
}

impl Options {
    pub fn command(&self) -> Option<&str> {
        self.positionals.first().map(String::as_str)
    }
    pub fn args(&self) -> &[String] {
        self.positionals.get(1..).unwrap_or(&[])
    }
    pub fn arg(&self, index: usize) -> Option<&str> {
        self.args().get(index).map(String::as_str)
    }
    pub fn timeout(&self) -> std::time::Duration {
        std::time::Duration::from_millis(self.timeout_ms)
    }
}

fn number<T: std::str::FromStr>(flag: &str, raw: &str) -> Result<T, String> {
    raw.parse::<T>()
        .map_err(|_| format!("{flag} 的取值无效：{raw}"))
}

pub fn parse<I: IntoIterator<Item = String>>(args: I) -> Result<Options, String> {
    let mut o = Options::default();
    let mut it = args.into_iter();
    let mut seen = BTreeSet::new();
    while let Some(raw) = it.next() {
        if raw == "--" {
            o.positionals.extend(it);
            break;
        }
        if !raw.starts_with('-') || raw == "-" || raw.parse::<f64>().is_ok() {
            o.positionals.push(raw);
            continue;
        }
        let (flag, inline) = match raw.split_once('=') {
            Some((k, v)) if k.starts_with("--") => (k.to_string(), Some(v.to_string())),
            _ => (raw.clone(), None),
        };
        if flag != "--param" && !seen.insert(flag.clone()) {
            return Err(format!("重复选项 {flag}"));
        }
        if inline.is_some()
            && matches!(
                flag.as_str(),
                "--json" | "--help" | "--version" | "--confirm-local" | "--request-approval"
            )
        {
            return Err(format!("{flag} 不接受取值"));
        }
        let mut take = |name: &str| -> Result<String, String> {
            inline
                .clone()
                .or_else(|| it.next())
                .filter(|s| !s.trim().is_empty() && !s.starts_with("--"))
                .ok_or_else(|| format!("{name} 缺少取值"))
        };
        match flag.as_str() {
            "--json" => o.json = true,
            "--request-approval" => o.request_approval = true,
            "--help" | "-h" => o.help = true,
            "--version" | "-V" => o.version = true,
            "--confirm-local" => {} // 兼容旧调用，命令行标记不能授予本机批准。
            "--pipe" => o.pipe = take("--pipe")?,
            "--timeout-ms" => {
                let raw = take("--timeout-ms")?;
                o.timeout_ms = number(&flag, &raw)?;
            }
            "--retries" => {
                let raw = take("--retries")?;
                o.retries = number(&flag, &raw)?;
            }
            "--request-id" => o.request_id = Some(take("--request-id")?),
            "--after" => {
                let raw = take("--after")?;
                o.after = Some(number(&flag, &raw)?);
            }
            "--count" => {
                let raw = take("--count")?;
                o.count = Some(number(&flag, &raw)?);
            }
            "--seconds" => {
                let raw = take("--seconds")?;
                o.seconds = Some(number(&flag, &raw)?);
            }
            "--channel" => o.channel = Some(take("--channel")?),
            "--param" => o.params.push(take("--param")?),
            "--preset" => o.preset = Some(take("--preset")?),
            "--strength" => o.strength = Some(take("--strength")?),
            "--params-out" => o.params_out = Some(take("--params-out")?),
            "--bit-depth" => {
                let raw = take("--bit-depth")?;
                let depth: u8 = number(&flag, &raw)?;
                if ![16, 24, 32].contains(&depth) {
                    return Err("--bit-depth 仅支持 16、24 或 32".into());
                }
                o.bit_depth = Some(depth);
            }
            other => return Err(format!("未知选项：{other}")),
        }
    }
    if o.timeout_ms == 0 || o.timeout_ms > 600_000 {
        return Err("--timeout-ms 应在 1 到 600000 之间".into());
    }
    if o.retries > 5 {
        return Err("--retries 应在 0 到 5 之间".into());
    }
    if let Some(0) = o.count {
        return Err("--count 必须大于 0".into());
    }
    if o.seconds.is_some_and(|s| !(0.05..=86400.0).contains(&s)) {
        return Err("--seconds 应在 0.05 到 86400 之间".into());
    }
    if let Some(id) = &o.request_id {
        if id.is_empty()
            || id.len() > 80
            || !id
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || b"_-".contains(&b))
        {
            return Err("--request-id 只能包含字母、数字、下划线和连字符，长度 1 至 80".into());
        }
    }
    if o.request_approval && !seen.contains("--timeout-ms") {
        o.timeout_ms = 120_000;
    }
    // 旧标记与请求审批同时出现时仍拒绝，不能把它解释为批准。
    o.request_approval &= !seen.contains("--confirm-local");
    let cmd = o.command().unwrap_or_default();
    let record_write =
        cmd == "record" && matches!(o.arg(0), Some("start" | "pause" | "resume" | "stop"));
    for flag in seen {
        let valid = match flag.as_str() {
            "--after" | "--count" | "--seconds" => cmd == "watch",
            "--request-approval" => record_write,
            "--request-id" if record_write => true,
            "--channel" | "--request-id" => matches!(cmd, "param" | "preset" | "scene"),
            "--confirm-local" => matches!(cmd, "route" | "record"),
            "--strength" => matches!(cmd, "render" | "export" | "preset"),
            "--preset" | "--params-out" | "--bit-depth" => matches!(cmd, "render" | "export"),
            _ => true,
        };
        if !valid {
            return Err(format!("{cmd} 不支持 {flag}"));
        }
    }
    if !o.params.is_empty() && !matches!(cmd, "render" | "export") {
        return Err("--param 仅用于离线处理".into());
    }
    if o.after.is_some_and(|n| n > 9_007_199_254_740_991) {
        return Err("事件序号超出范围".into());
    }
    if !o
        .pipe
        .strip_prefix(r"\\.\pipe\")
        .is_some_and(|name| !name.is_empty() && !name.contains(['/', '\\', ':']))
    {
        return Err("仅支持本机命名管道".into());
    }
    Ok(o)
}
