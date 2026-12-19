# 架构

## 分层图

```text
┌──────────────────────────────┐
│ UI 层（Vue 3 + TypeScript）   │  仅展示、交互、状态绑定
├──────────────────────────────┤
│ 应用层（src/app）             │  导入、诊断、翻译、处理、验证、导出
├──────────────────────────────┤
│ 领域核心（src/core）          │  纯 TypeScript，无 DOM / Vue / Web Audio
│ audio dsp measure diagnose    │
│ params process verify llm     │
│ export                        │
├──────────────────────────────┤
│ Worker 层（src/workers）      │  测量与处理独立线程
├──────────────────────────────┤
│ 资源层（src/assets）          │  仅本地资源，禁止外链
└──────────────────────────────┘
```

## 依赖方向

- 允许：`UI → app → core`。
- 允许：`app → workers → core`。
- 禁止：`core → UI`、`core → app`、`core → workers`。
- 禁止：`core` 引用 `window`、`document`、`Vue`、`AudioContext`、`OfflineAudioContext`。

## 数据流

```text
文件 → 扩展名校验
  → WAV 头部探测（64KB 起，最大 8MB）→ 容量判定（设备预算 + 4 副本）
  → MemoryAudioSource（整段驻留） 或 WavStreamingSource（按 data 偏移分块）
  → measure() / measureAudioSource() → MeasurementResult
  → diagnose() → DiagnosisReport
  → 翻译层（LLM 或模板）→ ParamState（用户可改）
  → processProduct()（两遍规划 + 分块渲染）
      内存模式：ProcessResult.samples
      流式模式：onOutput 块 → WavStreamWriter → Blob（不构造整段结果）
  → verify() → VerifyReport
  → 导出 WAV / 参数 JSON
```

## 音频来源抽象（AudioSource）

`src/core/audio/AudioSource.ts`：

```ts
interface AudioSource {
  readonly meta: { sampleRate: number; channels: number; totalSamples: number; name: string };
  read(startSample: number, count: number): Promise<Float32Array[]>; // 返回新数组，长度可短于 count
  dispose(): void;
}
```

| 实现                 | 适用             | 行为                                                         |
| -------------------- | ---------------- | ------------------------------------------------------------ |
| `MemoryAudioSource`  | 容量足够         | 持有整段 `Float32Array[]`，`read` 返回切片                   |
| `WavStreamingSource` | 超出容量且为 WAV | 按 `dataOffset + frame × frameBytes` 直接切片，块缓存 + 重试 |

- 容量判定位于 `src/core/audio/import-budget.ts`；判定只决定来源类型，不作为拒绝理由。
- 流式来源的总帧数按「声明 data 长度」与「文件真实大小」取小，避免 64KB 前缀探测导致少算。
- 压缩格式仍由浏览器整体解码，解码结束立即释放原始字节引用；`byteOffset === 0` 时不再复制 `ArrayBuffer`。

## 分块处理（ChunkStage）

`src/core/process/chunked.ts` 定义：

```ts
interface ChunkStage {
  push(input: Float32Array[], ctx: StageContext, state: StageState | null): StageEmit;
  flush?(state: StageState | null): StageEmit;
}
```

- 19 段阶段按注册表顺序执行；每段状态可序列化（`{ moduleId, data }`），块间接力。
- 有状态模块：Biquad 的 z1/z2、压缩包络与增益平滑、限幅前瞻、去齿音包络、降噪/去混响
  STFT 帧位置与 OLA 缓冲、瞬态快慢包络、饱和 DC 阻塞。
- 无需接力的阶段（复制、宽度等）保持无状态；所有阶段按「块大小无关」实现。
- 分块与整段逐样本一致（C1 最大误差 0），因此不启用交叉淡化；
  `crossfadeSamples = 2048` 为预留键，供未来新增无法完全接力的模块使用。
- 两遍式规划：`product-plan.ts` 先流式统计全曲需求（EQ 功率谱、降噪噪声谱、响度、
  真峰值、阶段峰值、相关度），再以静态操作序列渲染；响度/真峰值迭代各遍只测量到对应阶段。
- `processProduct()` 接受 `AudioInput`（声道数组或 `AudioSource`），支持 `onStage`、`onChunk`、
  `onOutput` 与 `signal`；流式模式下 `metricsAfter` 由 `StreamingMeasurement` 生成。

## 流式测量

`src/core/measure/streaming.ts` 的 `StreamingMeasurement` 与 `measureAudioSource()`：

| 指标                    | 流式策略                                         |
| ----------------------- | ------------------------------------------------ |
| 峰值/RMS/削波/DC/静音比 | 单遍累加                                         |
| LUFS/LRA                | K 加权 IIR 状态接力 + 100ms 小块能量；3 秒短时窗 |
| 真峰值                  | 32 抽头环形窗口 + 相位核，块间重叠               |
| 频谱/修复/演奏性        | 定长帧源（FFT 4096/1024/1024）逐块累计           |
| 立体声相关              | 和式统计（均值/协方差/方差）                     |

`tests/unit/measure-streaming.test.ts` 验证与整段 `measure()` 的 LUFS/TP 差异 ≤0.1。

## 流式导出

`src/core/export/wav-stream.ts`：

```text
写 44 字节头（长度占位）
→ 每块编码（16-bit PCM + TPDF / 24-bit PCM / 32-bit float）写入 parts
→ 结束后 partsToBlob() 合并
```

`src/app/streaming-jobs.ts` 将「处理 + 编码 + 峰值金字塔」串成一次流式任务，
`pipeline-runtime` 只在完成后创建对象 URL，不构造整段 `ProcessResult.samples`。

## 可视化按需

- 峰值金字塔：`StreamingPeakBuilder` 逐块生成 level0 并逐层聚合；`PeakPyramid` 不再持有 `source` 引用，
  因此原声数组可被 GC。
- 频谱图：`/src/app/visualization-spectrum.ts` 只计算可见时间范围，`SpectrogramCache` 按
  `(zoom, scroll)` 分块缓存，LRU 上限 `visualCacheChunks = 64`；缩放/滚动只重载视口。
- 原声与处理后共享同一时间轴与视口请求。

## 流式播放

- 小文件：保持 `AudioBuffer` 双路方案。
- 大文件：`src/app/streaming-player.ts` 使用单个 `MediaElementAudioSourceNode` + 两个 `GainNode`；
  A/B 只调增益，不重建 source，不创建整段 `AudioBuffer`。
- `HybridPlayer` 按音频来源自动选择路径；释放时关闭 `AudioContext`、断开节点并回收 `objectURL`。

## 结果版本与双轨监听

每次接受新音频时重置会话。应用层的 result-identity.ts 跟踪会话、参数、渲染、格式和结果版本。pipeline-runtime.ts 为处理任务分配递增代次，取消后丢弃迟到进度和结果。有效值、来源与理由在落地前复制。预览和失效结果无法下载。内存路径可单独重编码输出位深或采样率，流式编码变化需重新生成。

useParamHistory.ts 保存配对的后态。撤销时复制当前参数，重做时同步核心游标并恢复后态。参数原语每次释放只提交一笔。历史分支、加载预设、意图与助手变更在应用层合并。

AudioWorkbench.vue 拥有唯一主监听实例。验证控件通过 monitorKey 共享播放头、选区、听轨与音量。monitor-load.ts 按音源身份串行装载，流式 URL 在最后一个使用者断开后回收。分析器每 200 ms 读取最新位置，暂停补末帧，处理结束后保留 400 ms 冷却。两条波形共用时间轴，套印与并排各有独立标识。

## 应用壳与布局

- 单屏控制台：菜单条 / 左栏（`SidebarRail.vue`）/ 中央（显示坞 + 视图，`ViewHost.vue`）/ 右侧常驻 Agent（`AgentZoneColumn.vue`）/ 底部传输条（`TransportDock.vue`）。
- useConsoleGrid.ts 按实际滚动槽和面板宽度安排任务区。1280×720 上部三栏，任务区跨左中两栏，净宽不足时跨三栏。生成与试听操作放在独立底槽，避免覆盖机架。
- useViewPosition.ts 记录同一文件不同视图与模式的滚动位置。module-focus.ts 只定位当前机架。useParamFilter.ts 从可用定义检索参数，简单模式只挂载主控，专业模式可访问全部 143 项。
- 四类可调分隔条：左栏宽度、Agent 栏宽度、显示区高度、Agent 输入区高度（另有传输条高度为兼容保留项）。
- 布局状态由 `src/app/layout.ts` 管理：左右栏宽度、折叠、Agent 输入区高度、播放器高度、显示区高度；持久化 key `audiolens.layout.v1`。
- 中央工作区最小 480px；空间不足时先折叠左栏，再折叠右栏；<900px 进入单栏堆叠，Agent 区变为底部抽屉（`max-height: 60vh`，同一实例）。
- 分隔条 `PanelSeparator.vue`：Pointer Events、键盘 ±8/Shift ±24/Home/End、双击恢复默认、`role="separator"`；触屏命中区 12px。
- Agent 通过 `v-show` 保留同一文件的会话与草稿。新文件清除旧审批、事务和待办。请求代次与参数修订共同限制迟到响应。真实执行模式决定可逆操作是否先确认。

## 主题与界面偏好

- 主题：`src/app/useTheme.ts`，持久化 key `audiolens.theme.v1`；暗色为默认，浅色覆盖写在 `tokens.css` 的 `:root[data-theme="light"]`。
- 界面偏好：`src/app/useUiPrefs.ts`，持久化 key `audiolens.ui.v1`，结构 `{ version, mode: "simple" | "pro", tourDone, dismissedHints[], dismissedExplainers[] }`；读取失败或字段非法时回落默认。
- 新手指引：`src/app/useGuideLayer.ts` + `src/ui/guide/*`；诊断就绪后提示，未挂载的目标等待实际操作，跨页引导不代替用户执行生成。完成或跳过后写 `tourDone`。
- 令牌：`src/ui/styles/tokens.css` 只保留语义令牌，迁移期旧别名已删除（`theme-tokens.test.ts` 保证不再引用）。

## 界面文案与 i18n

- 全部界面文案集中在 `src/ui/i18n/zh-CN.ts`；组件只允许通过 `t()` 读取，禁止在 `.vue` 中硬编码中文。
- `tests/unit/ui/i18n-keys.test.ts` 校验 `t("key")` 字面量键存在；`tests/unit/ui/i18n-hardcoded.test.ts`
  扫描非注释中文，防止文案回退。
- 视频冻结组件 `MuxApproval.vue` 暂不参与该约束，待视频解冻后统一迁移。

## 可视化数据流

```text
原始/处理后 Float32Array[]
  → computePeakPyramid()（多级 min/max/RMS）
  → WaveformCanvas（Canvas 2D，overlay 独立绘制播放头/选区）

单声道混音
  → computeSpectrogram()（FFT 2048/4096、hop 512/1024、Hann、dBFS）
  → visual.worker（FFT 在 Worker 中执行）
  → SpectrogramCanvas（色图/频率轴/悬停读数）

播放头位置
  → analyzeSpectrum()（FFT 4096）
  → SpectrumAnalyzer（原声/处理后叠加、峰值标记）

采样
  → channelPeakDb / momentaryLufs / shortTermLufs
  → LevelMeter（峰值保持、LUFS-M/S/I、dBTP、相关度）
```

传输控制由 `src/app/transport.ts` 的 `TransportController` 负责：单 AudioContext、A/B 只改增益、循环、监听速率、音量/静音；音频缓冲首次播放时按需加载。

## Agent 直接执行闭环

```text
用户意图
  → parseIntent()（确定性规则）
  → resolveGoal()（可度量目标）
  → proposeParams()（首轮参数补丁）
  → runDirectLoop()
      每轮：事务快照 → applyParams → 处理 → evaluateGoal
            → 达标停止 / 迭代 / 无改善 / 震荡 / 用户停止
  → AgentTransaction + AgentEvaluation + 审计
  → UI：参数 diff、指标证据、目标状态、撤销
```

- 可逆 `apply_params` 默认直接执行；`agentExecutionMode=confirm` 时必须人工确认。
- 破坏性工具（导出、写文件、封装、提取）必须一次性确认令牌。
- Agent 评估只依据 `MeasurementResult`；未达标不得显示“已完成”。

## 同源 Agent Gateway（不做 BYOK）

- 配置在 `config/agent.json`：`schemaVersion`、`enabled`、`endpoint`、`model`、`timeoutMs`、
  `maxRetries`、`maxTurns`、`maxToolCalls`、`maxIterations`；**禁止 apiKey 字段**。
- 默认 `enabled=false`：完全离线，不发起任何网络请求。
- 启用后只请求同源端点（`isSameOriginEndpoint` 校验），20s 超时；429/5xx 重试，4xx 不重试。
- 请求体只含文本摘要（诊断、测量指标、参数、意图、有效参数键）；不含音频、PCM、频谱原始数组或文件路径。
- 响应经 `parseAgentProtocol` 校验为 `reply/goal/plan`；非法输出修复一次后仍非法则回退离线模板。
- 失败/超时/非法时进入 `degraded` 模式并用确定性模板继续；密钥只存在于服务端 Gateway。
- 遥测 `createLlmTelemetry` 只记录请求 ID、耗时、估算 token、错误码，不记录正文。

## 模块组织（单文件 ≤500 行）

- 应用壳：`App.vue` 只做布局/主题/快捷键绑定；业务在 `useWorkbenchSession`，布局在
  `useWorkbenchLayout`，快捷键在 `useAppShortcuts`，Preset 动作在 `usePresetActions`。
- 界面分层：`src/ui/primitives/`（26 个控件原语）、`src/ui/layout/`（菜单条、左栏、上下文条、
  视图宿主、Agent 列、传输条坞）、`src/ui/components/`（业务组件与参数机架）、`src/ui/guide/`
  （步骤提示、模块讲解、术语、新手引导）、`src/ui/display/`（画布内边距）、`src/ui/params/`
  （控件分发、模块分组、模块开关）。
- 应用层用例：`useGuideLayer`（引导 / 讲解 / 术语 / 模块级求助）、`useUiPrefs`（界面偏好）、
  `useDisplayCooldown`（处理期间与结束后的可视化冷却）、`useMeterSnapshot`（电平表快照）、
  `useTransportNav`（全局快捷键的播放 / 监听轨动作）、`agent-zone-types`（Agent 区对外句柄）。
- Agent：`useAgent` 编排；`agent-session-ops`（消息/工具卡/审计）、`agent-run`（事务/评估/迭代）、
  `agent-turn`（协议与模板路径）、`agent-types` 分担职责。
- 流水线：`usePipeline` 编排；`pipeline-runtime`（导入/测量/处理/预览运行时）、`pipeline-types`、
  `pipeline-params`、`pipeline-export`、`pipeline-translate` 承担类型、参数校验、导出与意图翻译。
  `pipeline-runtime` 在流式处理收尾时先创建对象 URL、再 `yieldToMain()` 让出主线程，把「产物 URL」与
  「结果页渲染」拆成两个短任务。
- 大文件链路：`audio/import-budget`（容量协商）、`audio/AudioSource`、`audio/streaming-source`、
  `process/chunked`（ChunkStage）、`process/product-pass`（单遍执行）、`process/product-plan`（两遍规划）、
  `measure/streaming*`、`export/wav-stream`、`app/streaming-jobs`、`app/streaming-player`。
- 分块阶段按职责拆分：`chunk-stages/linear`（增益/DC/滤波/单声道化）、`linear-repair`（Declip/De-click）、
  `spectral`（聚合出口）、`denoise-stage`、`dereverb-stage`、`eq-stage`、`ola`、`dynamic`（聚合出口）、
  `dynamic-eq-stage`、`color-stages`、`compressor-stage`、`stereo-stage`、`dynamic-state`、`shared`。
- 可视化：`useVisualization` 编排；`visualization-spectrum`（STFT/分析器/LRU）、
  `visualization-viewport`（缩放/滚动/跟随）、`visualization-input`（输入契约）与 `waveform-draw`。
- 处理链：`chain`（阶段编排）与 `chain-stages`（参数读取、滤波、去齿音、模块设置）。
- 诊断：`rules` 汇总，`rules-core`、`rules-repair` 分类实现，`rules-shared` 共享工具。

## Worker 协议

测量 Worker：

```text
主线程 → { type: "measure", requestId, samples, sampleRate }
Worker → { type: "result", requestId, measurement }
Worker → { type: "error", requestId, code, message }
```

处理 Worker：

```text
主线程 → { type: "process", requestId, samples, sampleRate, params }
主线程 → { type: "stream", requestId, file, header, name, params, sampleRate,
           chunkSamples?, fileName?, metricsBefore?, limitSamples? }
Worker → { type: "progress", requestId, stageName, completedStages, totalStages,
           chunkIndex?, totalChunks?, elapsedMs? }
Worker → { type: "result", requestId, result }
Worker → { type: "stream-result", requestId, stream }
Worker → { type: "abort", requestId }
Worker → { type: "aborted", requestId }
Worker → { type: "error", requestId, code, message }
```

`Float32Array` 使用 transferable 传递；同一 Worker 同时仅允许一个活动 `requestId`。
分块处理在 Worker 内循环，取消信号在每个块边界检查，最长响应延迟不超过一个块的处理时间。
流式路径把 `File`/`Blob` 与 WAV 头交给 Worker，由 Worker 重建 `WavStreamingSource`、
完成 19 段分块处理、测量与 WAV 导出，主线程只接收进度与最终产物
（`stream` 含 Blob、峰值金字塔、位深与文件名）。

## 错误码

核心错误码：

| 错误码                        | 场景                                                    |
| ----------------------------- | ------------------------------------------------------- |
| `DSP_UNSTABLE_FILTER`         | Biquad 系数不稳定                                       |
| `PROCESS_ABORTED`             | 处理被中止                                              |
| `PARAM_UNKNOWN_KEY`           | 参数键不存在                                            |
| `PARAM_INVALID`               | 参数值非法                                              |
| `PLAYER_ERROR`                | 播放器异常                                              |
| `LLM_ABORTED`                 | LLM 请求中止                                            |
| `UNSUPPORTED_FORMAT`          | 不支持的输入格式                                        |
| `FILE_TOO_LARGE`              | 设备内存不足且流式路径不可用（消息含时长/MB/预算/建议） |
| `STREAMING_UNAVAILABLE`       | 浏览器缺少流式所需 API                                  |
| `CHUNK_STATE_INVALID`         | 分块模块状态无法接力（含模块 id）                       |
| `DECODE_FAILED`               | 解码失败                                                |
| `EXPORT_FAILED`               | 导出失败                                                |
| `WORKSPACE_PERMISSION_DENIED` | 工作区权限被拒绝                                        |
| `WORKSPACE_WRITE_UNSUPPORTED` | 工作区不可写                                            |
| `NO_VIDEO_STREAM`             | 视频缺少视频流                                          |
| `NO_AUDIO_STREAM`             | 视频缺少音频流                                          |
| `EXTRACT_FAILED`              | 音轨提取失败                                            |
| `MUX_VERIFY_FAILED`           | 封装验证失败                                            |

错误码见 `docs/limits.md` 与 `src/core/errors.ts`。
