import fs from "node:fs";
import path from "node:path";
import { createHash, randomBytes } from "node:crypto";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

export const root = fileURLToPath(new URL("../../", import.meta.url));
export const runs = path.join(root, "artifacts/run/live");
export const sha = (data) => createHash("sha256").update(data).digest("hex");
export const hash = (file) => sha(fs.readFileSync(file));
export const now = () => new Date().toISOString();
export const read = (file) => JSON.parse(fs.readFileSync(file, "utf8").replace(/^\uFEFF/, ""));
export const print = (value) => process.stdout.write(JSON.stringify(value, null, 2) + "\n");
export const write = (file, value, replace = false) => {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, typeof value === "string" ? value : JSON.stringify(value, null, 2) + "\n", {
    flag: replace ? "w" : "wx",
  });
};
export function safe(dir, file) {
  if (
    typeof file !== "string" ||
    !file ||
    path.isAbsolute(file) ||
    file.includes(":") ||
    file.split(/[\\/]/).some((s) => !s || s === ".." || s === ".")
  )
    throw Error("不安全的证据路径");
  let p = dir;
  for (const part of file.split(/[\\/]/)) {
    p = path.join(p, part);
    if (fs.existsSync(p) && fs.lstatSync(p).isSymbolicLink()) throw Error("证据含链接 " + file);
  }
  return p;
}
export function files(dir) {
  return fs
    .readdirSync(dir, { recursive: true, withFileTypes: true })
    .filter((e) => e.isFile())
    .map((e) => path.relative(dir, path.join(e.parentPath, e.name)).replaceAll("\\", "/"))
    .sort();
}
export function sourceFiles() {
  const git = spawnSync("git", ["ls-files", "-z", "--cached", "--others", "--exclude-standard"], {
    cwd: root,
    encoding: "utf8",
  });
  const paths =
    git.status === 0
      ? git.stdout.split("\0").filter(Boolean)
      : fs
          .readdirSync(root)
          .filter(
            (s) =>
              ![
                ".git",
                "node_modules",
                "dist",
                "dist-product",
                "artifacts",
                "coverage",
                "result",
                ".runtime",
                "release",
                "test-results",
              ].includes(s),
          )
          .flatMap((k) =>
            fs.statSync(path.join(root, k)).isDirectory() ? files(path.join(root, k)).map((f) => `${k}/${f}`) : [k],
          );
  return paths
    .filter(
      (s) =>
        !/(^|\/)(?:\.env(?:\..*)?|.*\.(pem|key|pfx))$|^(?:native\/target|release|release-inputs|web-preview)\//.test(
          s,
        ) && fs.existsSync(path.join(root, s)),
    )
    .sort()
    .map((s) => [s, hash(safe(root, s))]);
}
export function startRun(specHash) {
  const entries = sourceFiles(),
    sourceHash = sha(JSON.stringify(entries)),
    startedUtc = now();
  const runId = startedUtc.replace(/[-:.]/g, "") + "-" + sourceHash.slice(0, 12) + "-" + randomBytes(4).toString("hex");
  const dir = path.join(runs, runId, "L00/attempt-1");
  const git = (...args) => spawnSync("git", args, { encoding: "utf8", cwd: root }).stdout?.trim() || null;
  write(path.join(dir, "START.json"), {
    stage: "L00",
    runId,
    root,
    sourceHash,
    specHash,
    startedUtc,
    head: git("rev-parse", "HEAD"),
    branch: git("branch", "--show-current"),
    untracked: git("ls-files", "--others", "--exclude-standard")?.split("\n") ?? [],
    status: git("status", "--porcelain"),
  });
  write(path.join(dir, "files.json"), entries);
  for (const name of ["original", "sandbox/AudioLens"])
    for (const [file, digest] of entries) {
      const target = path.join(root, "artifacts/live-sandboxes", runId, name, file);
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.copyFileSync(path.join(root, file), target, fs.constants.COPYFILE_EXCL);
      if (hash(target) !== digest) throw Error("备份校验失败 " + file);
    }
  return runId;
}
export function localTools() {
  const base = path.join(root, "artifacts/live-tools");
  const home = path.join(base, "cargo");
  const env = { ...process.env };
  if (process.platform === "win32") {
    // 固定本项目的工具主目录与 GNU 目标。cargo 子命令同样优先使用实际工具，避免代理初始化用户目录。
    env.CARGO_HOME = home;
    env.RUSTUP_HOME = path.join(base, "rustup");
    env.RUSTUP_TOOLCHAIN = "1.85.1-x86_64-pc-windows-gnu";
    const bin = path.join(env.RUSTUP_HOME, "toolchains", env.RUSTUP_TOOLCHAIN, "bin");
    env.PATH = [bin, path.join(home, "bin"), process.env.PATH].join(path.delimiter);
    delete env.Path;
  }
  return env;
}
// H1 的集显型号由设备登记指定，不能由名称猜测。H2 仅记录线程数，不作为门槛。
export function hardwareGaps(machine, info, registered, arch = process.arch) {
  if (!["H1", "H2"].includes(machine)) throw Error("请选择 H1 或 H2");
  const missing = [];
  if (!info.os?.includes("Windows 11") || arch !== "x64" || info.storage !== "SSD")
    missing.push("Windows 11 x64 / SSD");
  if (machine === "H1") {
    if (!(info.cores === 4 && info.threads === 8 && info.ramGiB >= 8 && info.ramGiB <= 16))
      missing.push("H1 需 4 物理核心、8 线程及 8–16 GiB RAM");
    if (!info.chassis?.some((n) => [8, 9, 10, 14, 30, 31, 32].includes(n))) missing.push("H1 缺少笔记本机型读回");
    if (!registered?.integratedGpu || !info.gpu?.includes(registered.integratedGpu))
      missing.push("H1 登记的集成显卡与系统读回不匹配");
    if (info.acOnline !== true) missing.push("H1 未确认接通交流电源");
    if (!/381b4222-f694-41f0-9685-ff5bb260df2e/i.test(info.power)) missing.push("H1 当前未读到平衡电源计划");
  } else if (!(info.cores >= 8 && info.ramGiB >= 16)) missing.push("H2 至少需 8 物理核心及 16 GiB RAM");
  if (
    !Array.isArray(registered?.wiring) ||
    !registered.wiring.includes("A1") ||
    (machine === "H2" &&
      (!registered.wiring.includes("A2") ||
        !Number.isFinite(registered.periodMs) ||
        !(registered.periodMs > 0 && registered.periodMs <= 5)))
  )
    missing.push("缺少实际声卡、独立时钟或短周期读回");
  return missing;
}

export function doctor(machine) {
  const env = localTools();
  const cmd = (name, ...args) => {
    const r = spawnSync(name, args, { encoding: "utf8", env, timeout: 90000, windowsHide: true });
    if (args.includes("-EncodedCommand") && r.status !== 0)
      throw Error(`硬件采集失败 ${r.error?.message ?? r.status} ${r.stderr?.slice(-450)}`);
    return r.status === 0 ? r.stdout.trim() : null;
  };
  const script = `[Console]::OutputEncoding=[System.Text.UTF8Encoding]::new($false)
  $ErrorActionPreference='SilentlyContinue'
  $ProgressPreference='SilentlyContinue'
  $cpu=Get-CimInstance Win32_Processor|Select-Object -First 1
  $os=Get-CimInstance Win32_OperatingSystem
  $disk=Get-Partition -DriveLetter (Get-Location).Drive.Name|Get-Disk
  $media=Get-PhysicalDisk|Where-Object { $_.DeviceId -eq $disk.Number }
  Add-Type -AssemblyName System.Windows.Forms
  [ordered]@{cpu=$cpu.Name;cores=$cpu.NumberOfCores;threads=$cpu.NumberOfLogicalProcessors;build=$os.BuildNumber;os=$os.Caption;
  chassis=@((Get-CimInstance Win32_SystemEnclosure).ChassisTypes);acOnline=([System.Windows.Forms.SystemInformation]::PowerStatus.PowerLineStatus -eq 'Online');
  ramGiB=((Get-CimInstance Win32_PhysicalMemory|Measure-Object -Property Capacity -Sum).Sum / 1GB);gpu=@((Get-CimInstance Win32_VideoController).Name);
  power=(powercfg.exe /getactivescheme);storage=[string]$media.MediaType;freeBytes=(Get-PSDrive (Get-Location).Drive.Name).Free;
  chrome=(Get-Item "$env:ProgramFiles\\Google\\Chrome\\Application\\chrome.exe").VersionInfo.ProductVersion;
  edge=(Get-Item "\${env:ProgramFiles(x86)}\\Microsoft\\Edge\\Application\\msedge.exe").VersionInfo.ProductVersion;
  webview=@(Get-ChildItem "\${env:ProgramFiles(x86)}\\Microsoft\\EdgeWebView\\Application" -Directory | Select-Object -ExpandProperty Name);
  sdk=@(Get-ChildItem "\${env:ProgramFiles(x86)}\\Windows Kits\\10\\Lib" -Directory|Select-Object -ExpandProperty Name);
  drivers=@(Get-CimInstance Win32_PnPSignedDriver | Where-Object DeviceClass -eq 'MEDIA' | Select-Object DriverVersion,DriverProviderName,IsSigned);
  endpoints=@(Get-CimInstance Win32_PnPEntity | Where-Object PNPClass -eq 'AudioEndpoint'|Select-Object -ExpandProperty DeviceID)
  }|ConvertTo-Json -Depth 5 -Compress`;
  const data = cmd(
    "powershell.exe",
    "-NoProfile",
    "-NonInteractive",
    "-EncodedCommand",
    Buffer.from(script, "utf16le").toString("base64"),
  );
  if (!data) throw Error("硬件采集子进程无有效结果");
  const info = JSON.parse(data);
  info.endpoints = info.endpoints?.map((id) => sha(id).slice(0, 16)).sort() ?? [];
  // 新增的运行条件单独核验，保留已冻结机器指纹的字段集。
  const fingerprint = sha(
    JSON.stringify({ ...info, freeBytes: undefined, chassis: undefined, acOnline: undefined, arch: process.arch }),
  );
  // 旧清单对目录列表整体取指纹，单独保留原始值以便复核。仅四段版本号可算作运行时。
  info.webviewDirectories = info.webview ?? [];
  info.webview = info.webviewDirectories.filter((name) => /^\d+(?:\.\d+){3}$/.test(name));
  const tools = {
    node: process.version,
    npm: cmd("powershell.exe", "-NoProfile", "-Command", "npm.cmd --version"),
    cargo: cmd("cargo", "-V"),
    rust: cmd("rustc", "-Vv"),
    targets: cmd("rustup", "target", "list", "--installed"),
    playwright: cmd(process.execPath, "node_modules/@playwright/test/cli.js", "--version"),
  };
  const missing = [];
  if (!["H1", "H2"].includes(machine)) throw Error("请选择 H1 或 H2");
  if (!info.chrome || !info.edge || !info.webview?.length || !info.sdk?.length)
    missing.push("浏览器、WebView2 或 SDK 版本");
  if (!tools.targets?.includes("wasm32-unknown-unknown") || !tools.rust) missing.push("Rust / wasm32");
  if (tools.node !== "v22.19.0" || !(parseInt(tools.npm) >= 10)) missing.push("Node 22.19.0 / npm 10+");
  const proof = path.join(runs, "machines", `${machine}.json`);
  const registered = fs.existsSync(proof) ? read(proof) : null;
  if (registered?.fingerprint !== fingerprint) missing.push("未核验的物理机和接线指纹");
  missing.push(...hardwareGaps(machine, info, registered));
  return { machine, fingerprint, info, tools, missing, status: missing.length ? "BLOCKED" : "READY" };
}
