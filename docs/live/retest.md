# 复测与证据

[返回索引](README.md) · [构建前提](build.md) · [接线与恢复](wiring.md)

下列为复测步骤，本文没有执行这些测试。使用隔离副本、已授权夹具和对应设备。每行单独执行并立即记录 `$LASTEXITCODE`、标准输出、标准错误和时间。保留旧失败及复现条件，不用末行结果代表整组。

## 开发检查

先按构建说明准备依赖、`live:plan` 运行索引、原生和两套网页产物。浏览器用正式 Chrome、Edge，另备 Playwright Chromium。端口占用时保留原进程。以下为子集，两个浏览器还需交换构建再跑一遍。

```powershell
npm.cmd run live:status -- --latest
npm.cmd run live:unit
npm.cmd run live:contract
npm.cmd run live:judges
npm.cmd run live:k-p0
npm.cmd run live:k-profiles
npm.cmd run live:e2e -- --surface W --browser chrome --dist dist --port 4173
npm.cmd run live:e2e -- --surface W --browser msedge --dist dist-product --port 4174
```

[网页脚本](../../scripts/live/browser.mjs) 自启本机服务器，浏览器带静音参数、初始权限为空。`--six`、`--cycles`、`--rendered`、`--voice` 可分次检查六轨、重复启停、重渲染交接、变声副本。不得用这些结果代替真实开麦、可闻试听或独立录回。开发运行且授权使用 WASAPI 输出时可另跑以下静音诊断。N 浏览器脚本用审批夹具，人工审批须另测。

```powershell
npm.cmd run live:native:check
npm.cmd run live:native:e2e -- --browser chrome
npm.cmd run live:native:e2e -- --browser msedge
```

## 本机媒体复测

**仅开发诊断，本文未执行。** Windows 上需 Node 22.19.0、已授权的 WASAPI 输出、匹配的 release 引擎和产品网页。最近运行须为 `DEVELOPMENT` 且无候选 ID。将 `<dist-product>` 替换为实际产品目录，路径有空格时加引号。

```text
npm run live:native:media-ui -- --browser chrome --dist <dist-product>
```

[浏览器脚本](../../scripts/live/native-media-browser.mjs)与[核验脚本](../../scripts/live/native-media-browser-check.mjs)模拟审批和 WAV 选择，阻断浏览器采集，抑制原生设备输出（`outputSuppressed=true`）。检查双窗口状态、宣传片、暂停与定位、切源、循环、调参、录音限制和紧急静音。查看运行目录下 `review/native-media-chrome-*/` 的 `START.json`、`result.json` 或 `FAILED.json` 及 `takes/`。`DIAGNOSTIC` 只表示开发诊断，不能据此判定 F06、T06、OUT01 或发布通过。

另按[用户步骤](manual.md#本机媒体播放)和[媒体命令](api.md#媒体命令)在获准环境人工复测。

1. N、D 分别核对初始静音、错码拒绝、主动点击、真实选择器取消、无音轨及不支持的编码。核对零麦克风请求、`inputId=null`，记录来源与真实输出。物理听音须关闭诊断抑制，低音量对照同段旁路与增强，另留独立录回证据。
2. 核对暂停时图帧前进而位置冻结、继续、定位、循环回绕、自然结束、从头播放及卸载。报告用 `playback.duration` 的**实际解码帧数**和 `rate`，不按容器标称时长推算。双窗口交错操作核对旧版本冲突及快照刷新，断线不重发。
3. 另核对录音审批、录音暂停时切源或定位被拒、紧急静音后独立停录。封段后在 `<录音根目录>/<takeId>/` 查 `session.json`、`events.ndjson`、`markers.ndjson`、`checksums.json` 和 `tracks/<轨名>/<八位段号>.wav`。对照 `graph`、`clock`、`patch` 与录音起止事件，核对播放位置、循环次数、图帧、录制帧和回执。比对 `raw1`、`voice`、`mix`，确认 `raw2`–`raw4` 为零，日志不含路径或凭据。分轨回读不证明同版重放。

## 常驻 N 录音分层复测

1. 具备上述静音诊断前提后运行 `npm.cmd run live:native:take`。这是开发用模拟审批：查 CLI 缺申请标志被拒、开始、参数修改、网页暂停与继续、紧急静音仍在录、CLI 停录及过期版本冲突。比对回执与时间线，暂停期间录制帧不增，独立核验 `raw1`–`raw4`、`voice`、`mix` 六轨 WAV 帧数和全零 PCM 摘要。不能算人工授权或语音证据。
2. 人工按[启动确认表](build.md)分别测默认、普通双工、后台和短周期。测错码、拒绝、超时、断连及最后一个授权窗口关闭，核对实际停采或续录；CLI 写操作带 `--request-approval`，禁止重试。另测托盘独立停录后服务状态、终端停流和新会话不恢复旧操作。
3. 真机另录获准语音与同步标记，分别记录采集和渲染时钟、实际速率、漂移、缺口及对齐修正。按各自时基比对 `raw1` 原始输入、对齐后的处理输入、`voice` 处理后人声与 `mix` 混音，不能把对齐结果当原声或按等帧假定同步。跨应用须独立接收端录回。
4. 停录封段、停流并断开控制后，用副本只读重开，检查停流确认前不能试听或交接，切轨、切卷、损坏段及取消选择不会误用旧卷。核对所选 WAV 与 Studio 导入、导出的内容和时长。同版参数重放须另验，不能拿分卷导入代替。

## 用户路径与判据

| 范围              | 动作与需要保存的证据                                                                                                                                                         |
| ----------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| W 无权限          | 拒麦后用宣传片，调四项、专业 EQ、旁路、撤销、录音、Studio 导出。查无额外开麦请求、输入与输出 PCM、WAV 回读。两套构建及无网关静态子目录均测，含断外网与无共享内存             |
| W 授权            | 有线耳机下批准麦克风，试音、确认、撤销、重做、录制、重开、禁用一次调整并从原声重渲染。检查帧、分段散列、异常区间和原声未改。单测共享取消、无音轨与停止共享                   |
| T01–T03、OUT01–02 | 跟踪真实回调、外部双通道同步录回、独立数值参考。核对四项效果与专业参数、10/31 段往返、误差确认与草稿隔离。离线 K 不能替代物理往返                                            |
| T04–T06、OUT03–04 | 随机等响盲听至少 12 位非开发者，首次使用任务至少 6 人。四路不同标识音核对隔离、双输出漂移、虚拟麦克风和归还次序。六轨跨段、暂停、长卷和故障恢复由独立读回验证                |
| T07–T10、OUT05–07 | 视口、键盘、减少动态、真实模型与本地规则分测。制造上下游双故障、掉线、重连及用户后改。N/D/C 并发写同版本，核对冲突、重放和真实输出。R 两台手机分别测试配对、越权、撤销与断线 |
| T11–T12、OUT08    | 记录整树资源、压力、连续性和长稳。六轮至少 64 机时。另在 H2 的 W Chrome、W Edge、N、D 各连续 3 小时交替暂停、数字零和总线静音，逐次比对首尾标记与录回                        |
| T13–T14           | 原版与候选交错复测，保留覆盖率和峰值采样。独立进程复算，缺格、坏散列、错版本、漏 OUT 或一帧异常均应拒绝。L12 需另一复核者及干净机器安装、升级、回退、卸载记录                |

## Studio 回归

检查 `tests/fixtures/input/classroom.wav` 等夹具来源，缺件只在独立副本补齐，禁止覆盖样片和原始参考输出。按顺序运行，逐项归档 `artifacts/test/`、`artifacts/perf/`、`artifacts/agent/`、覆盖与打包清单。另手测长 WAV、视频换轨、批处理、预设、助手、撤销、等响 A/B、导出及旧便携包启停。

```powershell
npm.cmd exec -- playwright install chromium
npm.cmd run lint
npm.cmd run format:check
npm.cmd run typecheck
npm.cmd run agent:typecheck
npm.cmd run portable:check
npm.cmd run test:unit
npm.cmd run test:contract
npm.cmd run build
npm.cmd run test:e2e
npm.cmd run build:product
npm.cmd run test:e2e:product
npm.cmd run perf
npm.cmd run bench
npm.cmd run eval:agent
npm.cmd run preset:eval
npm.cmd run package:windows
```

## 冻结候选与总门禁

核对 [预算](../../config/live-budget.v1.json)、[矩阵](../../tests/live/matrix.v1.json)、[原性能预算](../../config/performance-budget.json) 和规范散列。H1 为指定低配实机，H2 为另一台具备短周期有线接口的实机，机器参数须和登记指纹相符。K 至少 360 格，S 为 70 配置各 3 轮，逐格保留最差轮。只在授权且满足各自前提的对应机器执行各行，命令可能报告阻塞或仅诊断。

```powershell
npm.cmd run live:doctor -- --machine H2
npm.cmd run live:hardware -- --machine H2 --test T02
npm.cmd run live:bench -- --matrix S --machine H1
npm.cmd run live:soak -- --machine H2 --surface N --hours 24
npm.cmd run live:all -- --machine H2 --resume
npm.cmd run live:verify -- --latest --recompute
```

在 `artifacts/run/live/<runId>/` 核对 `manifest.json`、`requirements.json`、`cells.json`、阶段 `Lxx/attempt-<n>/`、`raw/`、`derived/`、`review/` 和 `coverage/`。每格记录候选、机器、版本、实际格式、图、轮次、时长、帧数、样本量、原始文件散列、指标、阈值和退出码。区分夹具、模拟、物理和人工来源。个人声音仅留在授权机器，分享前脱敏。

`--latest` 核对解析出的候选 ID，跨机复算改用 `--candidate <id> --evidence <dir> --recompute`。总门禁退出码依次为 `3 INVALID_EVIDENCE`、`1 FAIL`、`2 BLOCKED`、`0 PASS`，按此前后顺序优先。缺真机、试听、可信证书、独立复核或运行时长时记录阻塞及解除条件。仅开发诊断、静音图或预览均不能证明发布通过。中断重跑完整时长，候选字节变化后重新全测。
