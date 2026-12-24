//! Cargo 运行隔离自检。生产扩展由同一源码单独编译为 cdylib，保持服务端 PID。
#[cfg(windows)]
mod pipe_guard;

#[cfg(windows)]
#[allow(dead_code)]
fn main() -> std::io::Result<()> {
    pipe_guard::self_check()?;
    if std::env::args().nth(1).as_deref() == Some("build-addon") {
        // Cargo 自动发现的是 bin。仅在构建机显式生成同源 Node 扩展。
        let root = std::path::Path::new(env!("CARGO_MANIFEST_DIR"));
        let output = root.join("../target/release/audiolens-pipe-guard.node");
        std::fs::create_dir_all(output.parent().unwrap())?;
        // 先链接到本次构建独占目录，避免链接失败时损坏既有产物。
        let staging = output.with_extension(format!("{}.tmp", std::process::id()));
        std::fs::create_dir(&staging)?;
        let built = staging.join("audiolens-pipe-guard.node");
        let status = std::process::Command::new("rustc")
            .args(["--edition=2021", "--crate-type=cdylib", "-O"])
            .env("CARGO_MANIFEST_DIR", root)
            .arg(root.join("src/bin/audiolens-pipe-guard.rs"))
            .arg("-o")
            .arg(&built)
            .status()?;
        if !status.success() {
            return Err(std::io::Error::other("pipe guard build failed"));
        }
        std::fs::rename(built, output)?;
        std::fs::remove_dir_all(staging)?;
    }
    Ok(())
}

#[cfg(not(windows))]
fn main() {
    std::process::exit(3);
}
