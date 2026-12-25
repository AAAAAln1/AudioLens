import { execFileSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { build } from "vite";
import { digest, inventory } from "./portable-files";

if (process.platform !== "win32" || process.arch !== "x64" || process.versions.node !== "22.19.0") {
  throw new Error("请用官方 Windows x64 Node.js 22.19.0 生成便携包");
}
const source = resolve("dist-product");
const files = inventory(source);
const output = resolve(process.argv[2] || "../AudioLens-发行版/AudioLens-Windows-x64.zip");
if (existsSync(output) || existsSync(`${output}.sha256`)) throw new Error(`已存在同名文件，请指定新路径 ${output}`);
const temp = mkdtempSync(join(tmpdir(), "audiolens-package-"));
const folder = join(temp, "AudioLens");
const runtime = join(folder, "runtime");

function include(from: string, to: string) {
  const dest = join(folder, to);
  mkdirSync(dirname(dest), { recursive: true });
  copyFileSync(from, dest);
}

try {
  // 将本地调音服务及其依赖打成单个模块，启动时无需 npm 或 Vite。
  await build({
    configFile: false,
    envFile: false,
    publicDir: false,
    ssr: { noExternal: true },
    build: {
      ssr: "scripts/portable-server.ts",
      target: "node22",
      outDir: runtime,
      emptyOutDir: false,
      rollupOptions: { output: { entryFileNames: "server.mjs", inlineDynamicImports: true } },
    },
  });
  for (const name of Object.keys(files)) include(join(source, name), `runtime/app/${name}`);
  writeFileSync(join(runtime, "files.json"), JSON.stringify(files));
  include(process.execPath, "runtime/node.exe");
  include(join(dirname(process.execPath), "LICENSE"), "runtime/licenses/Node.txt");
  include("node_modules/vue/LICENSE", "runtime/licenses/Vue.txt");
  include("LICENSE", "runtime/licenses/AudioLens.txt");
  const launcher = `@echo off
chcp 65001 >nul
title AudioLens
setlocal
set "NODE_OPTIONS="
set "NODE_PATH="
if not exist "%~dp0runtime\\node.exe" goto missing
if not exist "%~dp0runtime\\server.mjs" goto missing
"%~dp0runtime\\node.exe" "%~dp0runtime\\server.mjs"
if errorlevel 1 pause
exit /b
:missing
echo 请先右键压缩包，选择“全部解压”，再打开解压后的文件夹启动 AudioLens。
pause
exit /b 1
`;
  writeFileSync(join(folder, "启动 AudioLens.bat"), launcher.replace(/\r?\n/g, "\r\n"));
  writeFileSync(
    join(folder, "使用说明.txt"),
    "\ufeff" +
      `声镜 AudioLens · Windows 10/11 x64 便携版

1. 右键 ZIP 选择“全部解压”。打开解压后的文件夹，双击“启动 AudioLens.bat”。
2. 浏览器会自动打开。若没有打开，请把窗口里的本机地址复制到新版 Edge 或 Chrome。
3. 点“导入音频或视频”，选择视频。诊断完成后点“一键增强”。
4. 切换 A 原声和 B 处理后试听。点“导出增强版 MP4”，核对文件名，再点“生成并下载 MP4”。
5. 导出完成后会自动打开 result 文件夹并选中新文件；结果也保存在解压文件夹的 result 文件夹中。原文件不会被改写。使用结束后关闭启动窗口即可。

想先听听效果？点“体验样片”，等 Melodic Dubstep 视频诊断完成。
打开“调音助手”，选“离线模板”，点“更清晰”再点“发送”。处理完成后，点“对比试听”，边听边切换 A 和 B。
完整样片在 runtime\\app\\samples 文件夹内，启动时会检查它是否完好。

校验下载文件时，在压缩包所在目录打开 PowerShell，运行 Get-FileHash -Algorithm SHA256 "${basename(output)}"。
请将结果与发布页的 SHA-256 对照。ZIP 未签名，哈希仅校验文件完整性。
可用 Get-AuthenticodeSignature .\\runtime\\node.exe 检查内置 Node.js 的签名，正常状态为 Valid。

请保留 runtime 文件夹。已内置 FFmpeg 和运行环境，无需安装软件、配置路径或联网下载组件。
音视频在本机处理。主动启用在线调音模型时需要网络。多轨只保留首条画面与处理后的首条音轨。
画面不兼容 MP4 时可通过“其他下载”保存 WAV（同样保存到 result 文件夹）。浏览器无法预览时仍可处理声音。
许可材料位于 runtime\\licenses、runtime\\app\\THIRD_PARTY_NOTICES.md 与 runtime\\app\\licenses。
`.replace(/\r?\n/g, "\r\n"),
  );
  mkdirSync(dirname(output), { recursive: true });
  execFileSync(
    "powershell.exe",
    [
      "-NoProfile",
      "-NonInteractive",
      "-Command",
      "$ErrorActionPreference='Stop'; Add-Type -AssemblyName System.IO.Compression.FileSystem; [IO.Compression.ZipFile]::CreateFromDirectory($env:AL_INPUT,$env:AL_OUTPUT,[IO.Compression.CompressionLevel]::Optimal,$true,[Text.Encoding]::UTF8)",
    ],
    { env: { ...process.env, AL_INPUT: folder, AL_OUTPUT: output } },
  );
  writeFileSync(`${output}.sha256`, `${digest(readFileSync(output))}  ${basename(output)}\n`, { flag: "wx" });
  process.stdout.write(`${output}\n`);
} finally {
  rmSync(temp, { recursive: true, force: true });
}
