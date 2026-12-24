//! 类型化错误与退出码。成功 0、参数错 2、授权错 3、冲突 4、设备错 5、超时 6、内部错 1。
#[derive(Debug, Clone)]
pub struct CliError {
    pub code: &'static str,
    pub message: String,
}

impl CliError {
    pub fn new(code: &'static str, message: impl Into<String>) -> Self {
        Self {
            code,
            message: message.into(),
        }
    }
    pub fn exit_code(&self) -> i32 {
        match self.code {
            "INVALID_PARAM" | "ROUTE_CYCLE" => 2,
            "PERMISSION_DENIED" | "APPROVAL_REQUIRED" => 3,
            "REVISION_CONFLICT" => 4,
            "DEVICE_LOST" | "DEVICE_BUSY" | "UNSUPPORTED" => 5,
            "TIMEOUT" | "MODEL_TIMEOUT" => 6,
            _ => 1,
        }
    }
}

impl std::fmt::Display for CliError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "{}", self.message)
    }
}

pub type CliResult<T> = Result<T, CliError>;

pub fn message_for(code: &str) -> &'static str {
    match code {
        "PERMISSION_DENIED" => "未授权或来源不被允许",
        "DEVICE_BUSY" => "设备被占用",
        "DEVICE_LOST" => "本机原生引擎未运行或已中断",
        "UNSUPPORTED" => "当前能力或操作未支持",
        "ROUTE_CYCLE" => "发现回送环，整批拒绝",
        "REVISION_CONFLICT" => "状态已变化，请重新读取后重试",
        "INVALID_PARAM" => "参数或请求格式无效",
        "OVERLOAD" => "控制队列繁忙，请稍后重试",
        "STORAGE_FULL" => "存储空间不足",
        "WRITE_STALL" => "写入停滞",
        "MODEL_TIMEOUT" => "模型响应超时",
        "APPROVAL_REQUIRED" => "需要本机确认",
        "INCOMPLETE_SESSION" => "会话状态不完整或请求无法确认",
        "TIMEOUT" => "操作超时",
        "INTERNAL" => "服务端内部错误",
        _ => "未知错误",
    }
}

pub fn from_code(code: &str, detail: Option<&str>) -> CliError {
    let base = message_for(code);
    let message = match detail {
        Some(d) if !d.is_empty() && d != base && !d.eq_ignore_ascii_case(code) => {
            format!("{base}：{d}")
        }
        _ => base.to_string(),
    };
    let code: &'static str = match code {
        "PERMISSION_DENIED" => "PERMISSION_DENIED",
        "DEVICE_BUSY" => "DEVICE_BUSY",
        "DEVICE_LOST" => "DEVICE_LOST",
        "UNSUPPORTED" => "UNSUPPORTED",
        "ROUTE_CYCLE" => "ROUTE_CYCLE",
        "REVISION_CONFLICT" => "REVISION_CONFLICT",
        "INVALID_PARAM" => "INVALID_PARAM",
        "OVERLOAD" => "OVERLOAD",
        "STORAGE_FULL" => "STORAGE_FULL",
        "WRITE_STALL" => "WRITE_STALL",
        "MODEL_TIMEOUT" => "MODEL_TIMEOUT",
        "APPROVAL_REQUIRED" => "APPROVAL_REQUIRED",
        "INCOMPLETE_SESSION" => "INCOMPLETE_SESSION",
        "TIMEOUT" => "TIMEOUT",
        _ => "INTERNAL",
    };
    CliError::new(code, message)
}
