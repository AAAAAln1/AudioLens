#[cfg(windows)]
mod launcher;

#[cfg(windows)]
fn main() -> std::process::ExitCode {
    match launcher::run() {
        Ok(()) => std::process::ExitCode::SUCCESS,
        Err(error) => {
            eprintln!("AudioLens Live 启动失败：{error}");
            std::process::ExitCode::FAILURE
        }
    }
}

#[cfg(not(windows))]
fn main() {
    eprintln!("AudioLens Live 本机启动器需要 Windows");
    std::process::exit(1);
}
