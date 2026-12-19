# AudioLens 声镜 · 内置 Agent 专业技能集成说明

六项技能已接入工作台的「Agent 助手」。音频测量、参数决策、渲染、复测和撤销都能在本机完成。默认使用离线模板；配置兼容 OpenAI Chat Completions 的在线模型后，模型可以补充听辨建议。

## 先试一次可撤销的处理

在项目根目录打开终端，使用 Node.js **22.19.0** 和 npm 10。首次从源码启动时执行以下命令，已有依赖和产品构建时可直接执行最后一行。

```powershell
node --version
npm.cmd ci
npm.cmd run build:product
npm.cmd run preview:product
```

打开 [本机离线工作台](http://127.0.0.1:4174/)。如只想使用已构建的离线版本，且本机装有 Python 3，也可直接在同一目录运行 `python -m http.server 4174 --bind 127.0.0.1 --directory dist-product`。两个服务只需启动一个。使用 HTTP 打开页面，保证模块和 Worker 能正常加载。

1. 导入 WAV 或选用内置 DJ 样片。等待诊断完成，再展开「Agent 助手」。未完成诊断时，页面会禁用聊天输入框。
2. 输入 `技能列表`，然后输入 `如何增强电音底鼓？`。前者显示六项技能，后者给出当前素材的测量依据，二者都不生成处理事务。
3. 输入 `轻档增强电音底鼓，先问我确认`。检查起音量和次低频依据，点击「确认应用」才会渲染。「拒绝」会丢弃提案。
4. 查看「直接执行事务」中的变更和复测值。把原声与处理后匹配到相近听感响度，在同一段循环 A/B。点击「撤销本次修改」恢复参数，旧渲染随即失效。导出前需重新处理。

默认每次会话最多 4 轮，达到上限后清空会话再试。需要每次审阅时开启「执行前确认」。自动执行模式下，明确要求处理的指令可以直接修改可逆参数。导出、写入、封装等独立操作仍沿用宿主的权限和确认流程。

## 根据素材选择技能

| 技能及 ID                             | 可直接发送的指令                                 | 处理后重点检查                         |
| ------------------------------------- | ------------------------------------------------ | -------------------------------------- |
| 现场声场与折叠保护 `live-space`       | `优化现场声场，保留观众声`                       | 单声道折叠损失、Side/Mid 比值和真峰值  |
| 电音瞬态与次低频 `edm-impact`         | `增强电音但不要削低频`                           | 20–90 Hz 相对功率、峰值因数和真峰值    |
| 对白底噪与早期反射 `dialogue-room`    | `只去掉底噪`、`只去混响`、`减轻教室底噪并去混响` | 句间噪声、起音和尾音、混响代理量       |
| 分频齿音控制 `split-sibilance`        | `控制齿音并保留咬字`                             | 齿音能量比、高频刺耳指标和辅音清晰度   |
| 节目响度交付 `program-delivery`       | `对齐广播播出响度`、`对齐播客 -16 LUFS`          | 全节目积分响度、真峰值                 |
| 编码余量与采样间峰值 `codec-headroom` | `为流媒体转码预留真峰值余量`                     | 预估增益缺口、PCM 真峰值、最终解码峰值 |

音乐、人声技能接受「轻档」「标准档」「强档」，未指定时使用标准档。两个交付技能由节目类型及明确数值决定目标，强档不会额外提高响度。音乐技能会套用对应预设中的音频处理项，可能覆盖已有 EQ、瞬态和立体声设置。已有精调时先保存自己的参数或启用确认模式。

### 现场与电音

- **现场**。低频宽度维持 100%。单声道、Side/Mid ≤ −60 dB、整体相关度低于 0.30 或折叠损失 ≥ 3 dB 时停止扩宽。中频和高频分别检查相位风险和相关度，风险频段回到 100%。无风险时轻、标准、强档的中频/高频宽度依次为 105%/108%、109%/114%、112%/119%。扩宽时只对差分分量调整宽度，关闭去混响以保留观众与场馆尾韵。
- **复测**。现场目标为真峰值 ≤ −1.5 dBTP，折叠损失最多增加 0.5 dB。允许扩宽时 Side/Mid 至少增加 0.05 dB，暂停扩宽时允许最多下降 0.5 dB。切到单声道复听主唱、军鼓中心定位及观众声消失的程度。全频相关度高也可能掩盖中高频相消。
- **电音**。先把 20–40、40–60、60–90 Hz 三段相对能量转换成线性功率求和，再转回 dB。合计高于 −2.5 dB 时，前三段 EQ 的额外提升分别封顶在 +0.6 dB。沿用 10 Hz 高通和 17 段固定增益 EQ，关掉自动修复，减少把持续贝斯误当工频的机会。
- **瞬态**。左右声道共享快慢包络，按 1.5 ms 和 30 ms 换算样本数。输入峰值因数低于 8 dB 或削波比例高于 0.1% 时，起音提升限制为 1.5 dB，其余情况最多 4 dB，延音为 0 dB。目标为真峰值 ≤ −2 dBTP，次低频相对能量下降不超过 0.75 dB，峰值因数至少增加 0.25 dB。检查底鼓第一击与随后贝斯的衔接，避免单靠音量差判断冲击力。

**处理范围为整曲。** 电音技能对整曲的瞬态事件生效，尚未独立识别 Drop。`只增强 Drop`、`仅处理副歌的电音`、`01:25 增强电音` 等局部指令会被拦下。选区可用于对照试听。

### 对白与齿音

系统的 `snrDb` 取帧电平 P90 与 P10 的差。连续发声、周期节拍和缺少停顿的片段会影响解释。`reverbRatio` 也受周期性影响。先确认素材确有空隙和衰减尾音，再决定降噪和去混响的组合。

| 判断依据                                     | 默认决策                                                                                                          | 建议复听的位置                                           |
| -------------------------------------------- | ----------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------- |
| 信噪比代理量低于 20 dB 或噪声底高于 −50 dBFS | 请求降噪时使用 Wiener，轻/标准/强档最大衰减 2/5/8 dB。代理量低于 3 dB 且静音占比低于 1% 时限至 3 dB               | 句间空白与同一句的持续元音，避免将整体电平降低误认成降噪 |
| 高噪声底、代理量 ≥ 20 dB 且不属于静段不足    | 噪声功率估计从第 7 百分位调至第 10 百分位。单独要求降噪时不会因高混响读数额外启用去混响                           | 轻声尾字与呼吸声，排查泵动、金属声                       |
| 用户要求处理反射且混响代理量 > 0.45          | 后期反射最大衰减 2/3/5 dB，早期保留约 35 ms，上限 4,800 个样本。低于阈值且明确要求去混响时只做 1 dB               | 辅音起点与相邻音节之间的拖尾                             |
| 指令提到保留尾音、发水、吞字或泵动           | 暂停增加去混响，需要降噪时限制到 2 dB                                                                             | 停顿前最后一个字是否被截断                               |
| 5–9 kHz 存在增益 ≥ 3.5 dB、Q ≥ 3.5 的共振    | 取最强合格峰，中心按 100 Hz 取整，缺少合格窄峰时从 6.8 kHz 开始。阈值取 RMS 减 16 dB 后取整，限制在 −42 至 −22 dB | s、sh 与元音交界，排除镲片、持续高频噪声引起的误触发     |

分频去齿音使用 1 ms 起音、45 ms 释放，三档最大衰减 1.5/4/6 dB。齿音比 ≤ 0.30 时最高衰减 2 dB。复测要求齿音比至少降低 5%，高频刺耳指标升幅不超过 0.5 dB。

对白标准降噪要求代理量至少提高 0.5 dB。只处理反射或保留尾音时容许代理量回落 0.5 dB。峰值因数最多下降 2 dB，启用去混响时代理量目标为输入减 0.01，下限为零。两种人声技能只在相关设置仍是默认值时停用默认 EQ、动态补偿、自动修复和削波混合。若上轮已开启去混响，明确说 `只去掉底噪` 可同时关掉去混响。

### 节目交付与转码

| 场景               |     默认目标 | 真峰值上限 |        项目响度容差 |
| ------------------ | -----------: | ---------: | ------------------: |
| 广播、R128         |     −23 LUFS |  −1.5 dBTP |             ±0.5 LU |
| 播客               |     −16 LUFS |  −1.5 dBTP |               ±1 LU |
| 流媒体音乐         |     −14 LUFS |  −1.5 dBTP |             ±0.3 LU |
| 仅预留转码峰值余量 | 输入响度下限 |    −2 dBTP | 允许下降最多 0.3 LU |

可输入 `对齐广播 −22.5 LUFS，预留 −1.2 dBTP`。响度范围为 −24 至 −9 LUFS，步长 0.5。真峰值范围为 −6 至 −1 dBTP，步长 0.1。非法数值或不兼容的交叉约束会导致整组拒绝。转码与节目交付同时命中时由编码技能处理，保留明确数值和广播等节目类型。音乐目标高于 −14 LUFS 且未指定峰值时，使用 −2 dBTP。

估计所需增益时使用目标响度减输入响度，可用余量取真峰值上限减输入真峰值。前者高于后者时，单靠线性增益无法同时达到两个目标。音乐及编码技能关闭削波混合，默认关闭均衡、动态补偿与自动修复。无输入削波时还会停用默认去削波。音乐场景只把仍为默认值的高通改为 10 Hz。已有手调高通和压缩保持原值。

普通增强与仅控制真峰值时，Agent 使用 `lufsMin` 复测原始综合响度下限。比如「为流媒体预留编码余量」会保护原声响度，「对齐流媒体响度」则指定 −14 LUFS。动态保护只减少可选的提升量。处理链用左右声道联动的局部限峰控制短时过峰，并复测最终响度。持续过载仍可能使响度低于目标。整集交付请测量完整节目。AAC/MP3 编码后需重新解码测量。工作台事务中的 `met` 只覆盖本次 PCM 指标。

## 现有 Agent 的接入点

| 目录或文件                                                                                                                                              | 接口与职责                                                           |
| ------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------- |
| [src/core/agent/skills/types.ts](../src/core/agent/skills/types.ts)、[registry.ts](../src/core/agent/skills/registry.ts)                                | ID、输入、决策结构、静态注册、意图分派与参数校验                     |
| [music.ts](../src/core/agent/skills/music.ts)、[dialogue.ts](../src/core/agent/skills/dialogue.ts)、[delivery.ts](../src/core/agent/skills/delivery.ts) | 六项决策函数，读取测量与参数来源，返回依据、参数补丁、目标和容差     |
| [evaluate.ts](../src/core/agent/skills/evaluate.ts)、[goals.ts](../src/core/agent/goals.ts)                                                             | 选择复测指标，区分上限、下限和双侧目标，合并公共保护条件             |
| [useAgent.ts](../src/app/useAgent.ts)、[agent-turn.ts](../src/app/agent-turn.ts)、[agent-run.ts](../src/app/agent-run.ts)                               | 真实对话入口、提案确认、请求过期处理、单次执行、事务与撤销           |
| [direct.ts](../src/core/agent/direct.ts)、[useAgentBridge.ts](../src/app/useAgentBridge.ts)                                                             | 调用原参数执行器，保存快照，桥接 `pipeline.applyParams()` 和结果失效 |
| [llm-bridge.ts](../src/core/agent/llm-bridge.ts)、[agent-config.ts](../src/app/agent-config.ts)                                                         | 普通计划、专项建议、模型白名单及同源配置                             |
| [scripts/agent-gateway.ts](../scripts/agent-gateway.ts)、[serve-agent.ts](../scripts/serve-agent.ts)、[start-agent.ps1](../scripts/start-agent.ps1)     | 本机模型代理、页面启动和掩码输入                                     |

`AgentChat` 经现有 `useAgent().submit(text)` 调用 `planSkillTurn()`。返回 `null` 时由原 Agent 处理。仅有 `message` 时在本地结束。有 `skill` 且无 `action` 时可向模型请求听辨建议，不写参数。含 `action` 的提案通过原 `apply_params` 执行。技能未增加原有 20 个工具的数量。

宿主已有 `agent` 实例时，可以这样发起一次确认式处理。生产界面应把批准动作绑定到用户点击，示例只提交提案。

```typescript
import type { UseAgentReturn } from "./src/app/useAgent";

export async function proposeEdm(agent: UseAgentReturn) {
  agent.setExecutionMode("confirm");
  await agent.submit("轻档增强电音底鼓");
  return agent.pending.value;
}
```

可直接运行的完整宿主示例见 [check-agent.ts](../scripts/check-agent.ts)。它把真实测量、当前参数、`processProduct` 和恢复函数注入 `useAgent()`，依次调用 `submit()`、`approve()`、`undo(transactionId)`。拒绝、取消、参数变更、迟到响应和处理失败的断言见 [skill-flow.test.ts](../tests/unit/agent/skill-flow.test.ts)。

### 参数与执行边界

1. 只加载随产品编译的定义。重复 ID、空匹配、有状态正则、非法模块或缺失决策函数会被隔离。问候和技能列表直接返回。明确否定、咨询、纯技能名称只读。日常语句按规则匹配，有歧义时建议开启确认模式。
2. 只允许产品处理链、单声道或双声道、有效 17 段测量和至少 400 ms 的非静音素材。最低采样率为 8 kHz，分频齿音技能要求高于 18 kHz。调整与文件操作需拆开，除交付和编码组合外，多技能请求须分轮提交。
3. 规划只复制本轮修改项，按产品链可用参数和技能模块清单过滤，再对合并状态做范围、步长及交叉校验。音乐缓存最多保存两种场景各三档的模板，提案数组每次独立复制。已匹配的参数不会触发重复渲染。
4. 宿主保存完整事务快照，专业技能限一次执行。等待期间切换文件或修改设置会使提案过期。执行异常时走原回滚路径。部分达标的结果允许试听和撤销，避免自动反复加重处理。
5. 复测值全部达标且公共保护条件通过时为 `met`。至少一项达标且公共保护条件通过为 `partial`。其余情况为 `not_met`。主观音色、空间和咬字仍需等响试听。

### 扩展新技能

在 `types.ts` 的 `SKILL_IDS` 加入稳定 ID。实现 `AudioSkill`，为 `match` 提供不匹配空串且无 `g`、`y` 标记的正则，`modules` 仅列实际需要的处理模块。在 `registry.ts` 的 `builtins` 注册。`decide()` 应保持输入只读，返回可解释的 `evidence`、合法的 `patch`、非空有限 `target` 和可选非负 `tolerance`。目标键新增时须在 `evaluate.ts` 补齐测量读取和比较方向，避免目标无人评估。

同步扩展 [skills.test.ts](../tests/unit/agent/skills.test.ts) 的请求表、[check-agent.ts](../scripts/check-agent.ts) 的素材场景和 [bench-agent.ts](../scripts/bench-agent.ts) 的请求集。先验证未命中、只读、反例、重复提案及异常隔离，再跑真实渲染和撤销。新增 DSP 参数时还需在现有 Schema 和产品链消费者中登记。

## 配置本机模型

静态页面默认 `offline`。本机网关只监听 [127.0.0.1 端口 4175](http://127.0.0.1:4175/)，通过入口页声明模型。打开该地址才能使用网关。重建 `dist-product` 后请重启服务。每次只运行下列一种启动方式，用 `Ctrl+C` 停止。

| 使用情形                        | PowerShell 命令                             | 选择的模型                 |
| ------------------------------- | ------------------------------------------- | -------------------------- |
| 无环境凭据，尝试免费服务并验证  | `npm.cmd run agent:serve -- --verify`       | `deepseek-v4.1-flash-free` |
| 在本机输入 OpenCode Zen 凭据    | `npm.cmd run agent:secure -- -Free -Verify` | `deepseek-v4.1-flash-free` |
| 在本机输入 OpenCode Go 订阅凭据 | `npm.cmd run agent:secure -- -Verify`       | `deepseek-v4.1-flash`      |
| 仅检查启动文件，不请求模型      | `npm.cmd run agent:secure -- -CheckOnly`    | 不启动服务                 |

如果密钥曾以明文出现在对话或日志中，请先在供应商控制台撤销旧密钥并换新。只在启动器的本机掩码提示中输入。不要把密钥填入聊天、前端配置、源文件或命令参数。启动器仅给子进程传递本次所选的凭据，网关读取后移除自身环境表中的对应变量，运行期间在服务端内存保留认证所需的值。直接运行 `agent:serve` 时优先使用已有 `OPENCODE_GO_API_KEY`，其次使用 `OPENCODE_API_KEY`。订阅适用范围和额度以供应商实际授权为准。

网关保持运行时，可在另一终端执行 `npm.cmd run agent:check -- --online`，报告写入 `artifacts/agent/model-check.json`。只有选中预期型号、HTTP 状态包含 200、`mode` 为 `online`、`localReply`、`readOnly`、`advice` 和 `pass` 均为 `true` 才算本次在线验证通过。服务端显示 `configured` 仅代表配置加载完成。401/403 需要核对凭据与使用权限，429 需要等待额度恢复，连接失败时先检查地址和服务。失败后本地技能仍可处理。

模型只能向专业技能补充文本。初次专项请求的用户内容仅包含 `request`、`decision`、`metrics`。原始音频和文件名不会被自动附加。手动输入的文字会被转发，请勿包含敏感内容。普通对话走既有协议，自动附带的文件名替换成「已导入」。专项返回带 `goal` 或 `plan` 时丢弃模型提案并使用本地决策。非法协议最多修复一次。专用客户端单次请求超时 30 秒，网络重试为零，网关超时 27 秒，并发上限 2，请求与上游响应上限分别为 64 和 128 KiB。

## 复现检查

在项目根目录执行。浏览器测试会启动自己的 4174 服务，请先关闭手动预览。需要本机 FFmpeg 支持 AAC、`libmp3lame` 和 `ebur128`，以及与锁文件匹配的 Playwright Chromium。

```powershell
npm.cmd run lint
npm.cmd run agent:typecheck
npm.cmd run build
npm.cmd run build:product
& .\node_modules\.bin\vitest.cmd run --no-color --reporter=dot --reporter=json --outputFile.json=artifacts/test/unit.json
npm.cmd run test:contract
npm.cmd run eval:agent
npm.cmd run agent:check
npm.cmd run agent:codecs
npm.cmd run agent:bench
& .\node_modules\.bin\playwright.cmd install chromium
npm.cmd run test:e2e:product
```

`agent:check` 核对执行和撤销，`agent:codecs` 默认要求解码真峰值通过。要把每个音质目标也纳入退出码，分别运行 `npm.cmd run agent:check -- --strict-quality` 和 `npm.cmd run agent:codecs -- --strict-quality`。复跑会覆盖 `artifacts/agent` 中对应的检测文件。

## 专业依据

- [ITU-R BS.1770-5](https://www.itu.int/dms_pub/itu-r/rec/bs/R-REC-BS.1770-5-202311-I!!PDF-E.pdf) 与 [EBU R128](https://tech.ebu.ch/publications/r128) 用于区分积分响度、真峰值测量与广播节目目标。
- [Apple Podcasts 音频要求](https://podcasters.apple.com/support/893-audio-requirements) 与 [Spotify 响度归一化](https://support.spotify.com/us/artists/article/loudness-normalization/) 用于区分节目交付与平台播放增益。平台播放参考值不构成统一的母带交付规格。
- [iZotope 母带处理实践](https://shopify.izotope.com/community/blog/10-tips-for-mastering-if-you-are-not-a-mastering-engineer)、[混音技术指南](https://downloads.izotope.com/guides/iZotope-Mixing-Guide-Principles-Tips-Techniques.pdf) 和 [Adobe 降噪与修复](https://helpx.adobe.com/sa_ar/audition/using/noise-reduction-restoration-effects.html) 提供声场、动态和修复的监听方法。分频阈值、包络时长、增益上限、真峰值余量与验收容差均为 AudioLens 的工程选择。
- 模型配置参照 [OpenCode Zen](https://opencode.ai/docs/zen/) 与 [OpenCode Go](https://opencode.ai/docs/go/)。模型目录、限额和可用客户端可能变化，使用前以真实只读检查和供应商条款为准。
