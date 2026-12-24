//! 本机页面的一次性确认。只允许选择内置提示，不从管道读取内容。
use audiolens_engine::{devices::Devices, Fault, Result};
use std::{
    io::{self, IsTerminal},
    os::windows::io::AsRawHandle,
};
use windows::{
    core::{w, PCWSTR},
    Win32::{
        Foundation::HANDLE,
        Storage::FileSystem::{GetFileType, FILE_TYPE_PIPE},
        UI::WindowsAndMessaging::{
            MessageBoxW, IDOK, MB_DEFBUTTON2, MB_ICONWARNING, MB_OKCANCEL, MB_SETFOREGROUND,
            MESSAGEBOX_RESULT,
        },
    },
};

fn redirected_pipe(stream: impl AsRawHandle + IsTerminal) -> bool {
    !stream.is_terminal()
        && unsafe { GetFileType(HANDLE(stream.as_raw_handle())) == FILE_TYPE_PIPE }
}

fn prompt(args: &[String]) -> Result<&'static str> {
    let [action] = args else {
        return Err(Fault::InvalidParam);
    };
    match action.as_str() {
        "control" => Ok("允许本机页面控制播放和调音吗？\n\n不会开启麦克风，也不会更改音频设备。"),
        "apo" => Ok(concat!(
            "允许控制已安装的 AudioLens 全局 APO 组件吗？\n\n",
            "处理发生在系统共享播放路径，会影响该输出设备上的所有声音；不会更改系统默认设备，",
            "不会开启麦克风，也不会安装或注册音频组件。\n",
            "租约到期或控制断开后自动退回原声，紧急静音会保持锁存直到你明确确认解除。"
        )),
        "loopback" => Ok(concat!(
            "允许采集本机系统音频吗？\n\n系统声音可能包含通知音和通话内容。",
            "采集的声音仅用于显示电平和音频处理，原声仍会播放。\n",
            "不会启用第二台输出设备，不会开启麦克风，也不会录音。"
        )),
        "listen" => Ok(concat!(
            "允许采集本机系统音频并在另一台设备上播放吗？\n\n",
            "系统声音可能包含通知音和通话内容。采集的声音将用于显示电平、处理和播放。",
            "原声仍会播放，两台设备同时出声可能产生重音。请先调低音量。\n",
            "不会开启麦克风，也不会录音。"
        )),
        "takeover" => Ok(concat!(
            "允许 AudioLens 临时接管电脑播放吗？\n\n",
            "会把 Windows 的普通播放（媒体与控制台）临时改为下面的虚拟入口，并由 AudioLens 处理后从所选耳机播放一次；",
            "正常停止时仅在仍持有控制权时恢复原设备。不会修改通话默认设备。\n",
            "紧急静音或异常中断后不会自动直放。请先暂停播放器，再到 Windows 设置 → 系统 → 声音 → 输出手动选回原设备。\n",
            "系统声音可能包含通知音和通话内容。不会开启麦克风，也不会录音。\n",
            "若过程中你手动改了播放设备，AudioLens 不会覆盖你的选择，并按提示请你手动恢复。"
        )),
        "mix" => Ok("允许同时采集系统声音和麦克风吗？\n\n系统声音可能含通知与通话。处理后的混音只在调音台内使用，原声继续播放。录音需另行确认。"),
        "mix-listen" => Ok("允许同时采集系统声音和麦克风，并在另一台设备播放混音吗？\n\n系统声音可能含通知与通话，原声继续播放。请先戴耳机、调低音量，避免重音和啸叫。录音需另行确认。"),
        "mic" => Ok("允许采集麦克风声音并在所选设备监听吗？\n\n请先戴好耳机并调低音量，避免啸叫。录音需另行确认。"),
        "record-system" => Ok("允许开始录音吗？\n\n所选设备的系统原声、处理声与混音将写入磁盘，可能含通知和通话。紧急静音不会停止录音。"),
        "resume-system" => Ok("允许恢复录音吗？\n\n将继续保存系统原声、处理声与混音，可能含通知和通话。紧急静音不会停止录音。"),
        "record-mix" => Ok("允许开始录音吗？\n\n将保存系统原声、处理声和包含麦克风的混音，可能含通知和通话。紧急静音不会停止录音。"),
        "resume-mix" => Ok("允许恢复录音吗？\n\n将继续保存系统原声、处理声和包含麦克风的混音。紧急静音不会停止录音。"),
        "record-mic" => Ok("允许开始录音吗？\n\n将保存麦克风原声、处理声和混音。紧急静音不会停止录音。"),
        "resume-mic" => Ok("允许恢复录音吗？\n\n将继续保存麦克风原声、处理声和混音。紧急静音不会停止录音。"),
        "record" => Ok("允许开始录音吗？\n\n录音将在后台持续写入磁盘。紧急静音不会停止录音。"),
        "resume" => Ok("允许恢复录音吗？\n\n录音将在后台继续写入磁盘。紧急静音不会停止录音。"),
        _ => Err(Fault::InvalidParam),
    }
}

fn single_line(value: &str) -> bool {
    !value.is_empty()
        && !value.chars().any(|c| {
            c.is_control() || matches!(c, '\u{2028}'..='\u{202e}' | '\u{2066}'..='\u{2069}')
        })
}

// 只根据宿主传入的端点标识查找本机名称，网页无法给原生确认框传入自定义提示。
fn details(action: &str) -> Result<String> {
    let required = |key| std::env::var(key).map_err(|_| Fault::PermissionDenied);
    if action.starts_with("record") || action.starts_with("resume") {
        let path = required("AUDIOLENS_TAKES")?;
        if !std::path::Path::new(&path).is_absolute() || !single_line(&path) {
            return Err(Fault::PermissionDenied);
        }
        let source = match required("AUDIOLENS_REQUESTER")?.as_str() {
            "pipe" => "本机命令行",
            "web" => "本机网页或桌面窗口",
            _ => return Err(Fault::PermissionDenied),
        };
        let lifetime = if action.contains('-') {
            "最后一个控制窗口断开后停止采集并保存录音。"
        } else {
            "关闭页面后仍可能录音，可从托盘停止。"
        };
        return Ok(format!("\n\n请求来自{source}\n保存到 {path}\n{lifetime}"));
    }
    let mut lines = String::new();
    if std::env::var("AUDIOLENS_REOPEN").as_deref() == Ok("1") {
        lines.push_str("\n\n上次会话已中断，重新开始会使用新设置。");
    }
    if action == "control" {
        return Ok(lines);
    }
    let devices = Devices::new()?;
    let list = devices.list(true)?;
    let name = |key, kind: &str| -> Result<String> {
        let id = required(key)?;
        let item = list
            .iter()
            .find(|d| d.id == id && d.kind == kind && d.reason_code.is_none())
            .ok_or(Fault::DeviceLost)?;
        let label = item
            .label
            .as_deref()
            .map(str::trim)
            .filter(|s| single_line(s))
            .unwrap_or("未命名设备");
        // 与前端 shortDeviceId 使用相同的显示短码，连接始终使用完整标识。
        let code = item.id.bytes().fold(2166136261u32, |hash, c| {
            (hash ^ u32::from(c)).wrapping_mul(16777619)
        });
        Ok(format!(
            "{}  #{code:08x}",
            label.chars().take(100).collect::<String>()
        ))
    };
    if action == "apo" {
        lines.push_str(&format!(
            "\n\n目标输出设备   {}",
            name("AUDIOLENS_APO_ID", "audiooutput")?
        ));
        lines
            .push_str("\n处理发生在系统共享播放路径；不会更改系统默认设备，也不会安装或注册组件。");
        lines.push_str(
            "\n租约到期或控制断开后自动回到原声；紧急静音将保持锁存，只有你在此页面明确确认解除才会恢复。",
        );
        return Ok(lines);
    }
    let (kind, caption) = if action == "mic" {
        ("audioinput", "麦克风")
    } else {
        ("audiooutput", "系统声音")
    };
    lines.push_str(&format!(
        "\n\n{caption}   {}",
        name("AUDIOLENS_SOURCE_ID", kind)?
    ));
    if matches!(action, "mix" | "mix-listen") {
        lines.push_str(&format!(
            "\n混入麦克风   {}",
            name("AUDIOLENS_MIX_ID", "audioinput")?
        ));
    }
    if matches!(action, "mic" | "listen" | "mix-listen" | "takeover") {
        lines.push_str(&format!(
            "\n监听输出   {}",
            name("AUDIOLENS_LISTEN_ID", "audiooutput")?
        ));
    }
    lines.push_str("\n最后一个控制窗口断开后停止采集。");
    Ok(lines)
}

fn show(text: &str) -> MESSAGEBOX_RESULT {
    let wide: Vec<_> = text.encode_utf16().chain([0]).collect();
    // 同步调用期间保持缓冲区有效。第二个按钮为取消。
    unsafe {
        MessageBoxW(
            None,
            PCWSTR(wide.as_ptr()),
            w!("AudioLens Live · 本机操作确认"),
            MB_OKCANCEL | MB_DEFBUTTON2 | MB_ICONWARNING | MB_SETFOREGROUND,
        )
    }
}

fn confirm_once(
    args: &[String],
    marker: Option<&str>,
    input_pipe: bool,
    output_pipe: bool,
    stderr_terminal: bool,
    ask: impl FnOnce(&'static str) -> MESSAGEBOX_RESULT,
) -> Result<serde_json::Value> {
    if marker != Some("1") || !input_pipe || !output_pipe || stderr_terminal {
        return Err(Fault::PermissionDenied);
    }
    // 关闭窗口、取消及系统调用失败均不授予权限。
    if ask(prompt(args)?) != IDOK {
        return Err(Fault::PermissionDenied);
    }
    Ok(serde_json::json!({"approved": true}))
}

pub(super) fn run(args: &[String]) -> Result<()> {
    let approval = confirm_once(
        args,
        std::env::var("AUDIOLENS_CONFIRM").ok().as_deref(),
        redirected_pipe(io::stdin()),
        redirected_pipe(io::stdout()),
        io::stderr().is_terminal(),
        |text| match details(&args[0]) {
            Ok(context) => show(&format!("{text}{context}")),
            Err(_) => MESSAGEBOX_RESULT(0),
        },
    )?;
    super::emit(&approval)
}

#[cfg(test)]
mod tests {
    use super::*;
    use windows::Win32::UI::WindowsAndMessaging::IDCANCEL;

    #[test]
    fn only_single_line_device_labels() {
        assert!(single_line("扬声器 (USB)"));
        for text in ["", "a\0b", "a\nb", "a\rb", "a\u{202e}b", "a\u{2066}b"] {
            assert!(!single_line(text));
        }
    }

    #[test]
    fn requires_marker_and_both_pipes_without_terminal() {
        for (marker, input, output, terminal) in [
            (None, true, true, false),
            (Some("0"), true, true, false),
            (Some("1 "), true, true, false),
            (Some("1"), false, true, false),
            (Some("1"), true, false, false),
            (Some("1"), true, true, true),
        ] {
            let result = confirm_once(&["control".into()], marker, input, output, terminal, |_| {
                panic!("不应弹窗")
            });
            assert_eq!(result, Err(Fault::PermissionDenied));
        }
    }

    #[test]
    fn rejects_untrusted_arguments_before_dialog() {
        for args in [
            vec![],
            vec![""],
            vec!["MIC"],
            vec!["mic "],
            vec!["自定义文本"],
            vec![r"C:\audio.wav"],
            vec!["https://example.invalid"],
            vec!["control", "record"],
            vec!["listen", "自定义文本"],
        ] {
            let args: Vec<_> = args.into_iter().map(String::from).collect();
            let result = confirm_once(&args, Some("1"), true, true, false, |_| panic!("不应弹窗"));
            assert_eq!(result, Err(Fault::InvalidParam));
        }
    }

    #[test]
    fn only_explicit_ok_approves() {
        for button in [IDCANCEL, MESSAGEBOX_RESULT(0), MESSAGEBOX_RESULT(6)] {
            let result = confirm_once(&["mic".into()], Some("1"), true, true, false, |_| button);
            assert_eq!(result, Err(Fault::PermissionDenied));
        }
    }

    #[test]
    fn fixed_prompts_and_exact_approval() {
        for (action, required) in [
            (
                "control",
                &[
                    "本机页面",
                    "控制播放和调音",
                    "不会开启麦克风",
                    "不会更改音频设备",
                ][..],
            ),
            (
                "loopback",
                &[
                    "本机系统音频",
                    "通知音",
                    "通话",
                    "仅用于显示电平",
                    "处理",
                    "原声仍会播放",
                    "不会启用第二台",
                    "不会开启麦克风",
                    "不会录音",
                ],
            ),
            (
                "listen",
                &[
                    "本机系统音频",
                    "通知音",
                    "通话",
                    "另一台设备",
                    "原声仍会播放",
                    "调低音量",
                    "重音",
                    "不会开启麦克风",
                    "不会录音",
                ],
            ),
            ("mic", &["采集麦克风", "监听", "耳机"]),
            ("mix", &["系统声音", "麦克风", "录音需另行确认"]),
            ("mix-listen", &["系统声音", "麦克风", "另一台设备", "耳机"]),
            ("record-system", &["开始录音", "系统原声", "通话"]),
            ("resume-system", &["恢复录音", "系统原声", "通话"]),
            ("record-mix", &["开始录音", "系统原声", "麦克风"]),
            ("resume-mix", &["恢复录音", "系统原声", "麦克风"]),
            ("record-mic", &["开始录音", "麦克风原声"]),
            ("resume-mic", &["恢复录音", "麦克风原声"]),
            (
                "record",
                &["开始录音", "后台", "写入磁盘", "紧急静音不会停止录音"],
            ),
            (
                "resume",
                &["恢复录音", "后台", "写入磁盘", "紧急静音不会停止录音"],
            ),
        ] {
            let result = confirm_once(&[action.into()], Some("1"), true, true, false, |text| {
                assert!(!text.contains('\0'));
                for &phrase in required {
                    assert!(text.contains(phrase), "{action} 缺少 {phrase}");
                }
                IDOK
            });
            assert_eq!(result, Ok(serde_json::json!({"approved": true})));
        }
    }
}
