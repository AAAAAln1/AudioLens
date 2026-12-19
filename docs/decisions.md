# 架构决策

以下八条为不可变原则，任何实现必须遵守。

## 1. 模型永远不接触音频

模型输入仅允许诊断摘要、用户意图、参数 Schema；输出仅允许参数值与理由。理由：隐私与可解释性；避免模型接触 PCM 后产生不可复现的行为。

## 2. 模型永远不执行处理

模型输出必须进入参数面板，由用户点击“应用并生成”后才允许 DSP 执行。理由：人机边界；模型无法为音频质量负责，处理必须可回滚、可审计。

## 3. 每个参数必须可手动调节

禁止只暴露档位、预设、黑盒按钮。理由：可解释与可复现；用户必须能修改任意参数并在确认后处理。

## 4. LLM 必须可降级

LLM 不可用时，系统必须使用确定性模板与默认参数，功能完整。理由：离线可用、结果稳定、避免外部依赖成为单点故障。

## 5. 音频必须全程本地处理

禁止上传、禁止远程解码、禁止远程处理。理由：隐私；浏览器端已具备足够算力完成测量与处理。

## 6. 结果必须可复现

同一输入、同一参数、同一版本必须产生同一输出。理由：可验证、可回归；确定性指纹用于锁定处理行为。

## 7. 运行时依赖仅允许 Vue

除 Vue 外的所有运行时能力必须自写；构建期依赖以 `package.json` 为准。理由：体积、供应链安全、浏览器兼容与零网络约束。

## 8. 界面文案必须集中管理

所有界面文案集中在 `src/ui/i18n/zh-CN.ts`，组件通过 `t()` 读取；`.vue` 中禁止非注释中文硬编码
（视频冻结组件 `MuxApproval.vue` 暂除外）。理由：文案一致、可审阅、避免同一状态多种表述；
`i18n-keys` 与 `i18n-hardcoded` 两个单测防止键缺失与文案回退。

## 版本与算法变更记录

- v1：初始版本。参数 Schema v1、诊断 Schema v1、Preset Schema v1。处理链顺序与确定性指纹基线在首个稳定版本固化。
- v2（性能基线单位修正）：`scripts/perf.ts` 的 tick 明确为 1 毫秒；`process.hrtime.bigint()` 纳秒计数统一换算为毫秒后计算 `ticksRatio = processingMillis / baselineMillis` 与 `samplesPerTick = totalSamples / processingMillis`。`maxProcessingTicksRatioVsBaseline` 由 8.0 调整为 400（上限，不得再上调），`minProcessingSamplesPerTick` 保持 1（不得下调），`maxPeakMemoryBytes` 保持 536870912。原因：原阈值把纳秒计数直接当作毫秒阈值使用，导致阈值在物理上不可达。实测 ticksRatio 229.9 / 258.6 / 279.7，1 秒音频处理耗时 0.70–0.81 秒；400 倍上限保留约 1.4 倍余量，仍可拦截数量级性能回退。
- v3（产品处理链定型）：模块注册表 `registryVersion = 1`，覆盖 19 个固定链路阶段；新增 103 个高级 DSP 参数（总数 170）与 18 个诊断码（总数 30）。动态 EQ 的 6 个 band 按参数表展开为 8 个参数/band（按参数表实现，以保证 sidechainHz 可调）。分段自动化作为覆盖层在阶段 0 与增益合并应用，不改变 19 阶段顺序；De-click/De-hum 作为修复阶段，仅在测量检测到爆音/哼声时生效。
- v4（参数 Schema 版本提升）：`ParamSchemaSummary` 与 `docs/params-schema.json` 的 `schemaVersion` 提升为 2，LLM 适配器只接受 v2 摘要并明确拒绝 v1；Preset Schema 仍为 v1，`fromPreset()` 对缺失的新参数以默认值补齐，旧 Preset 可继续导入。处理链顺序、诊断 Schema、测量 Schema 与确定性指纹不变。
- v5（性能优化与指纹基线更新）：真峰值增加 6dB 门限预筛、阶段轨迹只在响度/峰值收敛/输出阶段计算 LUFS 与真峰值、闭环 EQ 改为一次正向 STFT + 频域迭代 + 一次逆变换、重采样改为 1024 相位量化核、指纹改为 32 位高低字 FNV-1a（与 BigInt 结果逐位一致）、测量 FFT 复用缓冲区。EQ 的频域迭代改变了末位数值，确定性指纹基线随实现更新为 `a5de1e2b76b81f13` / `c8d5db9545a8ecd3`；处理链顺序与所有数值容差测试保持不变。
- v6（大文件导入与长音频处理，P0–P4）：
  - **撤销固定上限**：删除 `maxInputSamplesPerChannel` 与 `maxFileBytes` 及全部判断点（解码、测量、两个 UI 组件）。容量只决定「整段驻留/流式分块」，不再作为拒绝理由；仅当流式不可用时抛 `FILE_TOO_LARGE`，消息含实际时长、所需 MB、预算与建议。
  - **容量预算**：`memoryBudgetBytes = 0` 表示自动探测 `performance.memory`，失败回退保守 512MB 并标记 `conservative`；预算 = 可用 × `memoryBudgetRatio(0.6)`；`requiredCopies` 从架构分析的 6 降为 **4**（原始/解码块、阶段工作缓冲、测量帧窗口、输出编码块），与架构约定一致。容量 = `budget / (4 × channels × copies)`。
  - **头部探测**：WAV 先读 64KB，头部不足时按 4 倍增长至 8MB；总帧数按「声明 data 长度」与「文件真实大小」取小。流式来源曾按前缀的 `availableDataBytes` 计算总帧数，导致 64KB 前缀外被截断（10915 帧）；已改为按 `blob.size` 与声明长度取小，新增 S5 用例锁定。
  - **分块长度**：`chunkSamples = 96000`（2 秒 @48kHz）。理由：块越大状态接力次数越少、吞吐越高；块越小取消响应与内存峰值越低。2 秒在 19 段含 STFT/OLA 的阶段下使单块处理约几十毫秒，满足取消响应 ≤ 一个块；同时使峰值堆稳定在约 16MB（1–4 分钟输入实测 12.7→15.8MB）。
  - **preRoll 与交叉淡化**：19 段全部提供可序列化状态（Biquad z1/z2、包络、前瞻、STFT 帧位置/OLA、去齿音/瞬态/饱和），块间逐样本连续，实测 C1 最大误差 0，强于交叉淡化；因此不读取 preRoll，也不应用淡化。`crossfadeSamples = 2048` 保留为契约键（测试断言），仅在未来新增无法完全接力的模块时启用。不得因“未使用”删除该键。
  - **两遍式规划**：`product-plan` 先做 Pass A（0–8，EQ 功率谱 + 降噪噪声谱直方图）与 Pass B（0–15，响度/真峰值/瞬态/饱和/压缩峰值/相关度），再按阶段 `stopAfter` 迭代响度（16）与真峰值（17），最后整链渲染。规划期不保存整段中间结果；流式渲染只在 `onOutput` 输出块。
  - **流式测量口径**：LUFS 以 100ms 小块能量累加、400ms/100ms 块与 3s 短时窗；真峰值 32 抽头环形窗口；频谱/修复/演奏性与整段使用相同 FFT 尺寸与 hop。LUFS/TP 与整段差异 ≤0.1（测试锁定）。EQ 规划使用 4096/1024 功率谱，与整段 `streamPower` 同口径；降噪噪声谱改为每 bin 256 桶直方图 + 帧 RMS 直方图，避免整段功率数组。
  - **内存释放**：`PeakPyramid` 移除 `source` 引用，原声数组可被 GC；流式模式 `originalChannels` 保持空数组，播放使用 `objectURL`；频谱图只计算视口并按 `(zoom, scroll)` LRU 缓存 64 块。
  - **播放**：大文件用单个 `MediaElementAudioSourceNode` + 双 `GainNode`，A/B 只调增益不重建 source，不创建整段 `AudioBuffer`；小文件保留双 `AudioBuffer` 路径。
  - **指纹基线**：默认链与密集链分块/整段指纹一致，`tests/fixtures/expected/process-fingerprints.json` 未变更；若未来新增模块改变末位数值，必须在此记录新基线。
  - **测试语义调整**：`measure-spectrum.test.ts` 原「超长输入抛错」用例按 P0 改为「8,640,001 采样可正常测量」；`pipeline.test.ts` 的 `audioInfo` 断言改为包含 `mode/longAudio/capacityLabel`。未删除任何用例语义。
- v7（真实素材回归修复）：
  - **EQ 多块合并**：`EqStage.render` 一次 `flush` 可确定「完整块 + 部分块」，旧实现把块数组直接作为声道数组返回，下游只消费首块，导致 4:25 素材尾部丢 4,744 采样。现收集 `blocks` 后按声道 `mergeOutput`，与降噪/去混响的返回契约一致；新增「flush 一次确定两个块」单测。
  - **首次播放死锁**：播放按钮原为 `disabled=!snapshot.loaded`，而加载只发生在 `play()`/`toggleLoop()` 内。已移除禁用条件，首次播放按需加载；真实素材用例播放/暂停通过。
  - **真实素材一致性**：4:25 48kHz 双声道 MP3 解码后整段 vs 流式逐样本差 0、LUFS 差 7.1e-13、TP/峰值差 0；接缝阶跃 0.356 < 全局 0.546。
