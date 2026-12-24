mod control;
mod instance;
mod options;
mod tray;
mod win;

use std::env;
use std::io::{self, IsTerminal};
use std::os::windows::process::CommandExt;
use std::path::Path;
use std::process::{Command, Stdio};
use std::time::{Duration, Instant};
use windows::Win32::System::Threading::CREATE_NO_WINDOW;

type Result<T> = std::result::Result<T, Box<dyn std::error::Error + Send + Sync>>;

fn node(root: &Path) -> Command {
    let mut cmd = Command::new(root.join("node.exe"));
    // 仅保留本机运行所需变量，版本探测与宿主共用隔离环境。
    cmd.current_dir(root).env_clear();
    for key in [
        "SystemRoot",
        "WINDIR",
        "SystemDrive",
        "ProgramData",
        "ComSpec",
        "PATH",
        "TEMP",
        "TMP",
        "USERPROFILE",
        "LOCALAPPDATA",
        "APPDATA",
    ] {
        if let Some(value) = env::var_os(key) {
            cmd.env(key, value);
        }
    }
    cmd
}

fn check(root: &Path) -> Result<()> {
    for file in [
        "node.exe",
        "native-host.mjs",
        "audiolens-engine.exe",
        "index.html",
    ] {
        let path = root.join(file);
        if !path.is_file() || path.is_symlink() || path.metadata()?.len() == 0 {
            return Err(format!("发行包缺少或无法使用 {file}").into());
        }
    }
    let mut probe = node(root)
        .creation_flags(CREATE_NO_WINDOW.0)
        .arg("--version")
        .stdout(Stdio::piped())
        .stdin(Stdio::null())
        .spawn()?;
    let deadline = Instant::now() + Duration::from_secs(5);
    while probe.try_wait()?.is_none() {
        if Instant::now() >= deadline {
            let _ = probe.kill();
            let _ = probe.wait();
            return Err("Node 版本检查超时".into());
        }
        std::thread::sleep(Duration::from_millis(10));
    }
    let output = probe.wait_with_output()?;
    if !output.status.success() || String::from_utf8_lossy(&output.stdout).trim() != "v22.19.0" {
        return Err("需要同目录 Node v22.19.0".into());
    }
    Ok(())
}

pub fn run() -> Result<()> {
    let options = match options::parse(env::args_os().skip(1).collect())? {
        options::Action::Help => {
            println!("AudioLens.exe [--no-open] [--input 输入ID --output 输出ID [--short] [--background-capture]]
AudioLens.exe --check-env | --check | --help
默认打开本机网页；检测到 VB-CABLE 时自动把普通播放切到 CABLE Input 并回环至原耳机，停止或退出时恢复。其他音源需在 Windows 确认。右键托盘可退出。
高级双工需两个不同的 64 位小写十六进制端点标识。
指定端点不代表授权，仍需在控制台核对审批码并二次确认。后台采集需另外明确批准。
高级模式可输入 quit 退出。托盘右键查看状态、停止原生流或退出。可手动启用 Ctrl+Alt+M 紧急静音，仅本次有效。
--no-open 仅启动或显示已有地址，不打开网页
--check-env 或 --check 仅检查同目录文件与 Node v22.19.0");
            return Ok(());
        }
        options::Action::Launch(options) => options,
        options::Action::CheckEnv => {
            check(env::current_exe()?.parent().ok_or("无法定位发行目录")?)?;
            println!("AudioLens Live 文件检查通过，Node v22.19.0");
            return Ok(());
        }
    };
    let isolated = env::var_os("AUDIOLENS_LAUNCHER_TEST_ID");
    let result = launch(&options, isolated.as_deref());
    // 隔离夹具、检查命令和高级 CLI 不弹窗，保留标准输出和退出码。
    if let Err(error) = &result {
        if options.dialogs() && isolated.is_none() {
            win::alert(&format!("AudioLens Live 启动或运行失败。\n{error}"));
        }
    }
    result
}

fn launch(options: &options::Launch, isolated: Option<&std::ffi::OsStr>) -> Result<()> {
    let exe = env::current_exe()?;
    let root = exe.parent().ok_or("无法定位发行目录")?;
    check(root)?;
    // 隔离夹具只能查询 hello，绝不启动宿主、打开网页或回退到默认管道。
    if let Some(id) = isolated {
        options.check_isolated()?;
        let name = instance::test_pipe(id.to_str().ok_or("隔离标识无效")?)?;
        let origin = instance::discover(root, true, &name)?.ok_or("隔离实例不存在")?;
        println!("AudioLens Live 已在运行 {origin}/");
        return Ok(());
    }
    let guard = instance::Guard::acquire()?;
    // 同时覆盖启动器持锁但管道尚未就绪，以及已有独立宿主的情况。
    if !guard.is_primary() {
        options.check_existing()?;
    }
    if let Some(origin) = instance::discover(root, guard.is_primary(), instance::PIPE)? {
        options.check_existing()?;
        println!("AudioLens Live 已在运行 {origin}/");
        if !options.no_open {
            instance::browse(&origin)?;
        }
        return Ok(());
    }
    let dialogs = options.dialogs();
    if !dialogs && (!io::stdin().is_terminal() || !io::stderr().is_terminal()) {
        return Err("请从 Windows 交互式控制台启动以确认授权".into());
    }
    // 普通模式没有终端退出入口，必须先成功注册托盘才能创建宿主。
    let window = match tray::prepare(dialogs) {
        Ok(window) => Some(window),
        Err(error) if dialogs => return Err(format!("无法创建托盘，未启动服务。{error}").into()),
        Err(error) => {
            eprintln!("托盘不可用（{error}），请在本控制台输入 mute、stop 或 quit。");
            None
        }
    };
    let mut child = host_command(root, options).spawn()?;
    if let Some(window) = window {
        if let Err(error) = tray::run(root, &mut child, window, options) {
            if dialogs {
                let status = tray::shutdown(root, &mut child)?;
                return Err(format!("托盘不可用（{error}）。本机服务已退出 ({status})。").into());
            }
            eprintln!("托盘不可用（{error}），请在本控制台输入 mute、stop 或 quit。");
        }
    }
    let status = child.wait()?;
    if !status.success() {
        return Err(format!("本机服务异常退出 ({status})，请检查发行包版本和本机服务状态").into());
    }
    Ok(())
}

fn host_command(root: &Path, options: &options::Launch) -> Command {
    let mut cmd = node(root);
    // 本机发行包由启动器拉起，始终启用工作室本机模型网关，否则页面会被判为离线模式。
    cmd.args([
        "native-host.mjs",
        "--dist",
        ".",
        "--result-dir",
        "result",
        "--studio-gateway",
    ]);
    cmd.args(options.host_args());
    if options.dialogs() {
        without_console(&mut cmd);
    }
    cmd
}

fn without_console(cmd: &mut Command) {
    cmd.creation_flags(CREATE_NO_WINDOW.0)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null());
}

#[test]
fn host_command_enables_studio_gateway() {
    let launch = match options::parse(Vec::new()) {
        Ok(options::Action::Launch(launch)) => launch,
        _ => panic!("应为启动模式"),
    };
    let args: Vec<String> = host_command(Path::new("."), &launch)
        .get_args()
        .map(|arg| arg.to_string_lossy().into_owned())
        .collect();
    assert!(args.contains(&"--studio-gateway".to_string()));
}

#[test]
fn dialog_child_has_no_terminal_or_input() -> Result<()> {
    let repo = Path::new(env!("CARGO_MANIFEST_DIR"))
        .ancestors()
        .nth(2)
        .unwrap();
    let root = repo.parent().unwrap().join("_tools/node-v22.19.0-win-x64");
    let mut cmd = node(&root);
    without_console(&mut cmd);
    // 仅运行内存夹具，不加载宿主、音频引擎或真实用户配置。
    let script = r#"
        if (process.stdin.isTTY || process.stdout.isTTY || process.stderr.isTTY) process.exit(1);
        if (require('node:fs').readFileSync(0).length !== 0) process.exit(2);
    "#;
    let status = cmd.args(["-e", script]).status()?;
    assert!(status.success(), "{status}");
    Ok(())
}
