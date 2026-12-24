# 结构与构建

[返回索引](README.md) · [复测](retest.md) · [依赖与许可](compatibility.md)

## 源码地图

| 入口                                                                                                                                                                                        | 责任边界                                                                                                                                                                                                                                    |
| ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| [ModeHost.vue](../../src/ui/live/ModeHost.vue)、[App.vue](../../src/App.vue)                                                                                                                | 保持 Studio 实例，暂停旧播放器，按需加载网页或本机控制台                                                                                                                                                                                    |
| [网页会话](../../src/app/live/session.ts)、[来源](../../src/app/live/sources.ts)、[音频图](../../src/app/live/graph.ts)                                                                     | 管理浏览器上下文、轨道、控制、录制与释放                                                                                                                                                                                                    |
| [混音](../../src/core/live/mix.ts)、[参数](../../src/core/live/parameters.ts)、[助手审批](../../src/app/live/assistant.ts)                                                                  | 通道和总线、参数范围、预览及一次性批准                                                                                                                                                                                                      |
| [Worklet](../../src/workers/live/processor.ts)、[分析](../../src/workers/live/analysis.worker.ts)、[存储](../../src/workers/live/store.ts)、[重放](../../src/workers/live/replay.worker.ts) | 实时块处理、表头、分段及录后重渲染。Studio 保留原有全曲处理链                                                                                                                                                                               |
| [Rust DSP](../../native/dsp/src/lib.rs)、[引擎](../../native/engine/src/main.rs)、[宿主](../../scripts/live/native-host.mjs)                                                                | DSP 编译为原生库和 WASM。宿主通过[桥接层](../../scripts/live/native-bridge.mjs)默认启动 `host-media`，双工使用 `host-monitor`。桥接层未配置播放能力时使用 `host-silence`。录音由[录音控制](../../scripts/live/native-recording.mjs)另行核验 |
| [管道](../../scripts/live/native-ipc.mjs)、[CLI](../../native/cli/src/main.rs)、[桌面](../../native/desktop/src/main.rs)、[遥控服务](../../scripts/live/remote.mjs)                         | 当前用户本机控制、Tauri 发现已有服务、独立 HTTPS 遥控。接口见 [API](api.md)                                                                                                                                                                 |

## 本机媒体文件清单

- 宣传片原件 `public/samples/audiolens-promo.mp4` 随产品构建到 `dist-product/samples/audiolens-promo.mp4`。宿主从实际 `--dist` 目录下取 `samples/audiolens-promo.mp4` 并核对 SHA-256。
- N/D 共用 [控制台](../../src/ui/live/NativeConsole.vue)、[播放面板](../../src/ui/live/NativeMedia.vue)、[命令与回执](../../src/app/live/nativeMedia.ts)、[快照校验](../../src/app/live/nativeProtocol.ts) 和 [客户端](../../src/app/live/nativeClient.ts)。页面传控制数据，不传实时 PCM。
- [同源入口](../../scripts/live/local-http.mjs) → [媒体桥接](../../scripts/live/native-media-link.mjs) → [命令与路径校验](../../scripts/live/native-media.mjs) → [引擎提交](../../native/engine/src/host/media.rs)。[Windows 选择器](../../native/engine/src/media_picker.rs)由宿主调用，限本地普通文件，拒绝网络路径和链接重定向。
- [Media Foundation 解码](../../native/engine/src/media_decode.rs) → [工作线程预读](../../native/engine/src/media/feed.rs) → [播放控制](../../native/engine/src/media.rs)与[音频块处理](../../native/engine/src/media/render.rs)。首次先完整解码一遍，按输出采样率累计实际帧，再重开预读。定位从头线性跳过目标帧之前的样本。播放中换源先预热，在块边界提交并交叉淡化 20 ms。文件读取和解码不在音频回调中进行。
- [录制图](../../native/engine/src/host/record.rs)与[媒体复测](retest.md#本机媒体复测)分别说明录音取点和落盘核对。调用示例见[媒体命令](api.md#媒体命令)。

## 隔离构建

以下均从源码根目录用 PowerShell 逐行执行，本文未执行构建。使用独立副本，保留上版包和参考输出。检查每条 `$LASTEXITCODE`，失败时保留日志并停止依赖步骤。不要在正在使用的目录执行 `ci` 或覆盖已有发行输入。

1. [package.json](../../package.json) 要求 Node 22.19.0，配 npm 10+ 和 `package-lock.json`。先检查 `public/samples/audiolens-promo.mp4`、WASM 与测试夹具。离线机需预备匹配锁文件的 npm、Cargo 缓存、Rust 目标、编译链接工具与浏览器安装包。缺项记录阻塞，未验证完整离线重建。
2. [工具链](../../native/rust-toolchain.toml) 为 Rust 1.85.1、rustfmt、Clippy、`wasm32-unknown-unknown`。Windows 的 [localTools](../../scripts/live/io.mjs) 使用 `artifacts/live-tools/` 下的 `cargo` 与 `rustup`，固定 `1.85.1-x86_64-pc-windows-gnu`。核对 GNU 链接工具、Windows 开发环境与两份 Cargo.lock。桌面另需 WebView2 和桌面构建工具。
3. 仅构建网页可使用已核验的随源 WASM。启动开发服务器用 `npm.cmd run dev`（本机 5173）。生产预览使用下面两套产物，分别执行 `npm.cmd run preview`（4173）或 `npm.cmd run preview:product`（4174），不要直接双击 HTML。

```powershell
node --version
npm.cmd --version
npm.cmd ci
npm.cmd run build
npm.cmd run build:product
```

[Vite 配置](../../vite.config.ts) 输出 `dist/` 与 `dist-product/`，产品脚本另做包检查。两者都保留 Studio。静态站需完整保留相对资源和 WASM，按 `application/wasm` 提供。原 `npm.cmd run package:windows` 仍是旧便携包流程。

## N、C 和 D

内部验收命令 `live:plan` 和 `live:build` 依赖未公开的 1.1 与 1.2 规范原件。公开仓库可独立构建网页。直接编译 Windows 引擎与命令行可在项目根目录运行 `cargo build --manifest-path native/Cargo.toml --release --locked`，桌面端需单独构建。

新建验收运行时，`live:plan` 会核对散列、生成运行索引和恢复副本。已有运行先查状态，避免移动最新索引。`live:build` 依赖该索引，依次检查格式、Clippy、锁定的 release 测试、原生及 WASM 编译。

```powershell
npm.cmd run live:plan
npm.cmd run live:build -- --release
node native/desktop/cargo.mjs build --release --locked
npm.cmd run live:native -- --no-open
```

[主工作区](../../native/Cargo.toml) 包含 `dsp`、`engine`、`cli`，生成 `native/target/release/audiolens-engine.exe` 和 `audiolens.exe`。[构建脚本](../../scripts/live/build.mjs) 比对 `native/target/wasm32-unknown-unknown/release/audiolens_live.wasm`、`src/workers/live/audiolens_live.wasm` 和 `config/live-dsp.json`。摘要不一致先核对工具链和源码，不自动同步覆盖。[桌面工作区](../../native/desktop/Cargo.toml) 单独生成 `native/desktop/target/release/audiolens-desktop.exe`。

N 需 Windows 交互终端及本版 `dist-product/`。`--no-open` 时按终端实际地址打开页面。服务从 5286 到 5292 尝试回环端口，冲突时保留原进程。D 和 C 在另一终端使用同一服务。N 输入 `quit` 退出。R 需独立授权，默认关闭。

快捷启动检测到 VB-CABLE 时可能自动切换普通播放设备，详见[用户手册](manual.md)。需要双工时先退出已有实例，在包内 `windows-local` 用 `.\audiolens-engine.exe devices --names` 本机核对端点，分别把完整输入、输出 ID 填入 PowerShell 变量 `$inputId`、`$outputId`（不同的 64 位小写十六进制串），再运行 `.\AudioLens.exe --input $inputId --output $outputId`。两个端点必须成对提供；`--no-open` 只抑制自动打开页面。

核对端点、戴耳机调低音量，在 N 申请授权。按终端提示将下列 `<码>` 换成网页核对码，参数不是授权：

| 双工附加选项           | 本机终端输入                    |
| ---------------------- | ------------------------------- |
| 无                     | `MONITOR <码>`                  |
| `--background-capture` | `MONITOR BACKGROUND <码>`       |
| `--short`              | `MONITOR SHORT <码>`            |
| 两项同时使用           | `MONITOR BACKGROUND SHORT <码>` |

后台模式关页仍采集；短周期仅请求 48 kHz、每端不超过 5 ms，失败不回退，不代表往返延迟。录音须[另行授权](manual.md)，默认 `%LOCALAPPDATA%\AudioLens\Recordings`。源码宿主可用 `--record-dir` 指定专属本机目录，Windows 启动器不接受此参数。双工、跨应用隔离和自动恢复仍需独立实测。

## 发行输入与候选

- 先用 `npm.cmd run live:build -- --release` 构建共享内核、引擎、启动器、CLI 和当前用户专属管道扩展，再用 `npm.cmd run live:desktop:build` 构建桌面端及 `WebView2Loader.dll`。不要同时启动占用扩展的测试。
- `npm.cmd run live:assemble -- --development` 在当前运行的 `review/assembly-*/development` 下生成独立验收包。组装脚本复核源码与网页清单，并输出 `build-inputs.json`、`checksums.json` 和 `licenses/inventory.json`。`npm.cmd run live:smoke -- --assembly assembly-实际后缀` 检查文件、回环宿主、WebView2、CLI、关闭状态的遥控入口及工作室 WAV 读回。开发包不产生候选 ID。用 Node 22.19.0 执行 `npm.cmd run live:archive -- --assembly assembly-实际后缀` 时只指定一次组装目录名；归档会复核开发回执、源码指纹、缺件和摘要，仍为 `UNVERIFIED`，不代替正式冻结。
- `npm.cmd run live:assemble` 只用于正式输入准备。已有 `release-inputs/` 时拒绝覆盖。缺件或源码在构建期间变化会保留失败记录。`node scripts/live/isolated.mjs --regression` 在独立工作副本依次执行规范第 8.1 节 20 条命令，输出在运行的 `review/studio-regression-*`。
- `npm.cmd run live:package -- --preview --dist dist-product` 生成独立网页预览和 `WEB_PREVIEW.json`。它不代表全平台验收。
- [候选脚本](../../scripts/live/package.mjs) 的 `npm.cmd run live:package -- --release` 需要完整输入、匹配摘要及 L00–L10 阶段记录。成功才按 `release/live/<candidateId>/` 冻结候选及 `checksums.json`，仍需 L11 全测与 L12 独立复核。不得覆盖旧目录或把候选标成已发布。
