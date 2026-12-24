# 本机 API 与命令行

[返回索引](README.md) · [构建与启动](build.md) · [OpenAPI](../../contracts/live/openapi.v1.json) · [命令](../../contracts/live/command.schema.json) · [参数](../../contracts/live/parameters.v1.json) · [回执](../../contracts/live/applied.schema.json) · [事件](../../contracts/live/event.schema.json) · [错误](../../contracts/live/errors.v1.json)

以下按 [HTTP 服务](../../scripts/live/local-http.mjs)、[网页客户端](../../src/app/live/nativeClient.ts) 和 [CLI](../../native/cli/src/main.rs) 编写，示例未连接真机执行。W 静态页没有 N 的控制 API。N/D 默认静音，媒体和参数共用单个 `main` 通道。每次先检查会话能力与授权。

## HTTP v1

在 N 服务返回的同源页面调用，使用服务实际打印的 `127.0.0.1` 端口，前缀 `/api/live/v1`。服务校验 Host 和来源，不接受查询参数。POST 使用 UTF-8 `application/json` 对象，上限 64 KiB。使用内置客户端管理短期授权，禁止把凭据放进地址、示例、日志、命令历史或持久存储。

| 方法与相对端点                      | 输入和结果                                                                                                                                                      |
| ----------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `POST /authorize`                   | 页面生成一次性 8 位大写十六进制 `challenge`，仅提交该字段。用户核对终端提示后手动批准，终端默认等待 90 秒。返回 `sessionId` 和有效期 300 秒的授权，仅在内存使用 |
| `GET /capabilities`、`GET /devices` | 获权后查询支持范围、后端和设备。枚举不改变路由                                                                                                                  |
| `GET /sessions/{id}`                | 使用当前授权对应的会话 ID，获取 `epoch`、`revision`、`sequence`、`channelId` 和参数快照                                                                         |
| `POST /commands`                    | 提交下述事务。`202 accepted` 仍待生效，`200 applied` 才能按回执更新                                                                                             |
| `POST /emergency`                   | 发送 `{}` 请求紧急静音。没有对应的远程解除接口                                                                                                                  |
| `POST /disconnect`                  | 发送 `{}` 撤销本次控制授权及其事件连接，服务继续运行                                                                                                            |

普通授权请求由客户端在 `Authorization` 头使用 Bearer 方案。下面给出同源页面中的只读调用示例，`headers` 由已授权的调用方在内存传入。不要从浏览器存储中寻找授权值。

```js
async function readLiveSnapshot(sessionId, headers) {
  const response = await fetch(`/api/live/v1/sessions/${encodeURIComponent(sessionId)}`, {
    headers,
    cache: "no-store",
    signal: AbortSignal.timeout(5000),
  });
  const data = await response.json();
  if (!response.ok) throw new Error(data.reasonCode ?? `HTTP ${response.status}`);
  if (data.sessionId !== sessionId) throw new Error("INCOMPLETE_SESSION");
  return data;
}
```

`POST /commands` 请求体示例。`demo-session`、代次和版本均为示意值，调用时从新快照取得。用户确认后为每个新意图分配唯一 `requestId`。

```json
{
  "version": 1,
  "requestId": "example-gain-01",
  "sessionId": "demo-session",
  "epoch": 2,
  "baseRevision": 17,
  "operation": "applyTransaction",
  "args": { "edits": [{ "channelId": "main", "param": "input.gainDb", "value": -3 }] }
}
```

核对回执的 `requestId`、`epoch`、`revision`、`effectiveValues` 和 `appliedFrame`。帧号保留十进制字符串，不转成浮点数。仅对允许重试的参数事务，相同 ID 必须对应完全相同的请求。`409 REVISION_CONFLICT` 时重读快照并由用户复核差异。`400 INVALID_PARAM` 时核对参数范围和步长。`401/403` 重新申请本机授权，`DEVICE_LOST` 检查会话和设备，`429` 等在途请求结束。未确认写入先查询，禁止自动重放录音、授权或路由动作。

事件用同一主机的 WebSocket `/api/live/v1/events`。握手不带查询串、授权头或子协议。首条文本帧只含内存授权字段 `token` 和上次确认的非负整数序号 `after`。用 `sequence` 去重，收到 `snapshot` 时全量替换，断线或代次变化时先重新核对状态。参见[事件实现](../../scripts/live/local-http-events.mjs)。

## 媒体命令

仅限已获本机控制授权的 N/D 同源页面。由用户点击触发 `POST /commands`，不向 CLI、R 开放媒体写入。先读 `GET /sessions/{id}`，确认 `state=running`、有 `playback`、`inputId=null`。未加载时 `mode=silence`，有源时为 `playback`，双工 `monitor` 不支持。媒体结构见 [OpenAPI](../../contracts/live/openapi.v1.json) 的 `MediaCommand` 和 `MediaReceipt`。

示例用快照的 `sessionId`、`epoch`、`revision`、`playback.version` 填入对应字段。每次操作重新取值并生成新请求 ID。

```json
{
  "version": 1,
  "requestId": "example-media-01",
  "sessionId": "demo-session",
  "epoch": 2,
  "baseRevision": 17,
  "operation": "loadMedia",
  "args": { "playbackVersion": 0, "source": "demo" }
}
```

| `operation`   | 除 `playbackVersion` 外的 `args` 字段  | 生效行为                                                            |
| ------------- | -------------------------------------- | ------------------------------------------------------------------- |
| `loadMedia`   | `"source":"demo"` 或 `"source":"file"` | 宣传片或本机选择器，替换来源，从帧 `"0"` 播放，循环关闭             |
| `pauseMedia`  | 无                                     | 播放中暂停，位置冻结在生效帧对应的游标                              |
| `playMedia`   | 无                                     | 暂停后继续，已结束则从头播放                                        |
| `seekMedia`   | `"position":"48000"`                   | 非负十进制帧串，小于 `duration`。播放中继续，暂停或结束后定位为暂停 |
| `loopMedia`   | `"loop":true` 或 `false`               | 播放或暂停时设置循环                                                |
| `unloadMedia` | 无                                     | 清空来源，回到 `source=none`、`state=empty`                         |

`file` 只触发 Windows 选择器，请求不带路径、URL 或文件内容。取消选择按拒绝处理。宿主在选取、预读后复核权限和版本。控制审批不授予录音权，开始或继续录音另按下文核对 `RECORD` 码，审批期间播放版本变化须重新核对。

**回读**　仅认 `applied`。核对 `requestId`、`epoch`，媒体操作保持 `revision=baseRevision`。`effectiveValues.playback.version` 应为请求的 `playbackVersion + 1`，内外 `appliedFrame` 相同。上例生效边界应为版本 1、`demo`、`playing`、位置 `"0"`、`loop=false`。调参另用 `applyTransaction`，检查参数版本和实际值。

收到 `playback` 事件或操作结果后重读快照，核对 `mode`、来源、版本、状态、循环及 `outputSuppressed`。`position`、`duration` 按 `rate` 换算时间，`appliedFrame` 是图上的生效帧。快照位置可已前进、回绕或到达 `ended`。遇 `faulted` 查 `error`、`underruns`，区分 `OVERLOAD` 与 `INCOMPLETE_SESSION`。

- `epoch`、参数版本、播放版本或操作前提不符可返回 `REVISION_CONFLICT`。同 ID 改内容会被拒绝。冲突、超时或断线先拉新快照，由用户重新决定，禁止自动重发或再次打开选择器。
- `recording` 非 `off` 时禁止加载、切源、定位和卸载。播放暂停与录音暂停独立。紧急静音下媒体仅允许按状态暂停或卸载，录音限制仍有效。不能开始或恢复录音，已有录音须单独停止并回读 `recording=off`。

## CLI 示例

在源码根目录的 PowerShell 运行。先启动本机服务并在页面批准 N，保持当前用户默认命名管道可用。`--no-ipc` 会关闭管道。发行目录改用 `./cli/audiolens.exe`。

```powershell
$cli = '.\native\target\release\audiolens.exe'
& $cli --help
& $cli status --json
& $cli capabilities --json
& $cli devices --json
& $cli diagnose --json
& $cli route status --json
& $cli route check --json
& $cli record status --json
& $cli mute status --json
& $cli scene show --json
& $cli preset list --json
& $cli param input.gainDb --json
& $cli watch --after 0 --seconds 5 --json
```

`status --json` 先看 `active`、`routeState`、`activeOutput` 和 `muteReasons`，未运行时部分字段为空。`SILENCE_MODE` 表示当前无源静音，`OUTPUT_SUPPRESSED` 表示诊断抑制输出。用 `snapshot.playback` 回读播放状态，用 `diagnose --json` 查无声原因。仅在自己的测试会话中依次执行下面的写入，核对每次返回后再继续。离线示例另需有权使用的输入 WAV 和不存在的输出文件。

```powershell
& $cli param input.gainDb -3 --channel main --json
& $cli undo --json
& $cli render .\input.wav .\rendered.wav --bit-depth 24 --json
& $cli export .\input.wav .\exported.wav --params-out .\settings.json --json
```

录音先查 `record status --json` 和快照 `canRecord`。四个写操作均需 `--request-approval`，每次只执行一行并核对结果。**禁止重试录音写操作**，不要设置非零 `--retries`。超时、断连或回执不明时只查状态、录音 ID 和帧数，不换 ID 重发。

```powershell
& $cli record start --request-approval --json
& $cli record pause --request-approval --json
& $cli record resume --request-approval --json
& $cli record stop --request-approval --json
```

开始与继续各需在宿主交互终端核对请求来源、音源、断连行为和目录（默认 `%LOCALAPPDATA%\AudioLens\Recordings`），90 秒内输入 `RECORD <本次8位大写十六进制码>`。网页发起时还须和页面显示一致。暂停、停录无需输入码。`record stop` 只停录，不等于停流。

网页 `POST /commands` 使用 `startRecording`、`pauseRecording`、`resumeRecording`、`stopRecording`，`args` 带当前 `recordingVersion`，开始和继续另带新 `challenge`。同时校验会话、`epoch` 和 `baseRevision`。录音回执核对独立递增的 `recordingVersion` 和 `effectiveValues` 中的 `recording`、`takeId`、`frames`，不能只看参数版本。

- `scene export` / `scene apply` 范围为当前通道参数。`route set`、`route restore` 仍受限，`--confirm-local` 不授予权限。`record status` 的 `supported: false` 表示该图不可录。`route check` 分别只读检查输入、输出、混音格式和 Windows 三类默认角色，外部应用与物理可听性缺少录回时显示 `unknown`。
- `mute on` 请求紧急静音，`mute off` 被拒绝。`stop` 会停止共享引擎，影响其他窗口，服务退出另用 `quit`。`render` / `export` 调用独立 Studio 离线助手，发行版需 CLI 同目录的 `node.exe` 和 `offline-render.mjs`。
- 默认每次等待 5000 ms，`--timeout-ms` 范围 1–600000，`--retries` 默认 0、上限 5。`watch` 逐行输出 JSON。数据走标准输出，错误走标准错误。CLI 退出码为 0 成功、1 内部错误、2 参数、3 权限、4 冲突、5 设备、6 超时。不要按总门禁退出码解释。
