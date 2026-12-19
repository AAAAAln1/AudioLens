<video width="100%" controls playsinline>
  <source src="https://raw.githubusercontent.com/AAAAAln1/AudioLens/main/public/samples/audiolens-promo.mp4" type="video/mp4" />
</video>

# AudioLens（声镜）

**浏览器端音频诊断与修复工具：先定位问题，再用可逆、可验证的参数修复。** 音频在本机解码、测量、处理与导出，不上传服务器。

- **闭环流程**：诊断 → 可逆参数 → 处理 → 验证与 A/B → 导出，每一步都能回退与复现。
- **诊断先行**：综合响度、响度范围、真峰值、17 段频谱偏差与削波 / DC / 立体声相关等指标，把问题分成「可修 / 不可逆 / 修不了」。
- **可逆、可追溯**：每个参数带来源（默认 / 由测量推导 / 建议 / 用户修改），支持撤销重做与事务回滚。
- **纯前端 DSP**：FFT、STFT、Biquad、K 加权响度、True Peak 全部用 TypeScript 实现，不依赖服务端。
- **长音频流式处理**：超出内存预算的 WAV 自动按块读取、处理并流式导出。
- **视频换轨**：在本机提取音轨、调音，再以原画面复制的方式封装为 MP4，原文件保持不变。
- **内置 12 个场景预设**：每个预设提供轻 / 标准 / 强三档，一键增强后仍可进入专业模式精调。
- **常驻调音助手**：默认使用离线模板；可在本机接入 OpenAI Chat Completions 兼容模型补充听辨建议。
- **工作区批量处理**：选择目录后串行处理多个音频文件，逐文件输出结果与状态。

---

## 目录

- [界面截图](#界面截图)
- [快速开始](#快速开始)
- [使用流程](#使用流程)
- [技术架构](#技术架构)
- [测试与质量](#测试与质量)
- [隐私与边界](#隐私与边界)
- [已知限制](#已知限制)
- [贡献](#贡献)
- [许可证](#许可证)

---

## 界面截图

以下截图均由当前构建产物实际运行截取（暗色为默认主题）。

参数主界面：预设库、增强强度、基础主控旋钮与模块机架，右侧为常驻调音助手。

![参数主界面](docs/screenshots/hero-console.png)

首页：

![首页](docs/screenshots/01-home.png)

诊断页：先给出人话结论，再展示波形、诊断摘要与指标。

![诊断页](docs/screenshots/02-diagnosis.png)

对比导出：等响度 A/B 试听、原画面保留与 MP4 / WAV / 参数 JSON 导出。

![对比导出](docs/screenshots/03-result.png)

调音助手：多轮复测、达标评估与可撤销事务记录。

![调音助手](docs/screenshots/04-agent.png)

移动端参数页：

![移动端](docs/screenshots/05-mobile.png)

---

## 快速开始

### 环境要求

- Node.js **22.19.0**（`package.json` 的 `engines` 字段）
- npm 10+
- Chromium 仅端到端测试需要：`npx playwright install chromium`
- 建议使用新版 Chrome 或 Edge

### 安装与运行

```bash
npm ci

npm run dev        # 开发服务器 http://127.0.0.1:5173
npm run build      # 类型检查并构建到 dist/
npm run preview    # 预览构建产物 http://127.0.0.1:4173
```

`dev` 与 `preview` 均由 Vite 插件提供同源本机模型网关（`/api/agent`、`/api/agent/models`）。如果只把 `dist/` 部署到普通静态托管，应用仍可使用离线模板与全部本地处理，但没有在线模型配置能力。部署时请完整保留构建目录中的 Worker 与 `ffmpeg-core*.wasm` 及其相对路径（构建 `base` 固定为 `./`）。

---

## 使用流程

### 1. 导入

| 类型 | 格式                            | 处理方式                                                                                            |
| ---- | ------------------------------- | --------------------------------------------------------------------------------------------------- |
| 音频 | `.wav`                          | 自研解码：16/24/32-bit PCM、32-bit float（含 `WAVE_FORMAT_EXTENSIBLE`）；先读取 64KB 头部做容量判定 |
| 音频 | `.mp3`、`.m4a`                  | 浏览器 `decodeAudioData` 整体解码                                                                   |
| 视频 | `.mp4`、`.mov`、`.mkv`、`.webm` | 本地 FFmpeg WASM 探测容器，提取第一条音轨为 48 kHz 双声道 32-bit float WAV                          |

选择或拖入文件即可；也可以先用内置样片（AudioLens 宣传片，`public/samples/audiolens-promo.mp4`）体验完整流程。没有音轨的视频无法处理。

### 2. 诊断

诊断页给出：

- 响度与峰值：综合响度 LUFS、响度范围 LRA、真峰值 dBTP；
- 17 段频谱与参考曲线的偏差；
- 削波、DC 偏置、立体声相关度、静音比例等；
- 问题分组（可修 / 不可逆 / 修不了）与推荐处理顺序。

「修不了」是产品的一部分：对不可逆损伤只做提示，不承诺恢复。

### 3. 参数与 19 段处理链

处理链固定为 19 个阶段，顺序由模块注册表定义、不可调整：

```text
输入增益与 DC → Declip → De-click → De-hum → 降噪 → 去混响 → 高通/低通
→ 低频单声道化 → 动态 EQ → 17 段闭环 EQ → De-esser → 瞬态整形 → 饱和
→ 多段压缩 → 向上压缩 → 立体声宽度 → 响度归一 → 软削波与峰值收敛 → 输出
```

- **简单模式**：一键增强、预设与强度选择，以及整体音量、峰值上限、音色修正强度、动态提升等常用主控。
- **专业模式**：按名称、模块或键名检索参数，筛选已改项，查看参数来源与当前值，支持单参数复位、全局撤销 / 重做。
- 参数面板只展示当前处理链真实消费的参数，避免「调了没变化」。
- 支持「试听预览」（不写入全局参数）与「应用并生成」（写入参数并执行完整处理），处理中可取消。

### 4. 内置预设

12 个内置预设，每个均支持轻 / 标准 / 强三档（强度系数 0.60 / 1.00 / 1.35，仅缩放指定增益、修复深度或宽度偏移）：

通用音质增强、人声清晰、播客、课堂录音、社团采访、音乐、现场还原、电音专属、广播、轻修复、强修复、去齿音。

预设参数经单值与交叉约束校验；应用预设会替换音频处理参数并保留输出设置、诊断阈值、分段与全局偏好，可在参数页撤销。各预设的标准档参数范围、适用素材与设计依据见 [预设库](docs/preset-library.md)。用户自定义 Preset 保存在浏览器 `localStorage`，可导出 / 导入 JSON。

### 5. 验证与 A/B

- 处理前后指标对比（LUFS、LRA、真峰值、频谱偏差、相关度等）与 17 段频谱前后对照；
- 等响度 A/B：B 轨按响度差自动增益，切换只改增益，不重启音源；
- 展示处理状态（pass / warn / fail）与处理提示；「返回参数」保留当前处理结果。

### 6. 导出

- **WAV**：16/24/32-bit PCM 或 32-bit float，可选输出采样率；16-bit 使用 TPDF 抖动，文件名为 `<原名>-audiolens.wav`。
- **参数 JSON**：`<原名>-params.json`，包含 `schemaVersion`、参数值、来源与理由，可用于复现或分享 Preset。
- **MP4**：仅当输入带画面时提供。视频流直接复制，处理后音轨编码为 AAC 双声道（48 kHz、320 kbps），文件名为 `<原名>-audiolens.mp4`。

导出 MP4 只保留第一条非封面视频流与处理后的第一条音轨，其他音视频流及字幕不会写入。封装前需人工确认，原文件不被覆盖；**能导入容器不保证能导出 MP4**，原视频编码无法直接写入 MP4 时请单独导出 WAV。

### 7. 调音助手

右侧常驻助手默认使用**离线模板**，不发起网络请求；离线模式下也可执行可逆调参、复测与撤销。

- **可逆参数修改**：默认直接应用并处理，可在设置中开启「执行前确认」；每次修改记录事务快照，可撤销并恢复执行前参数。
- **自主评估**：执行后按目标（响度 / 清晰度 / 降噪 / 去齿音 / 温暖 / 广播 / 自定义）对比指标与安全约束，输出达标 / 部分达标 / 未达标及证据；连续无改善、参数震荡或达到上限时结束并说明原因。
- **六项内置技能**：`live-space`（现场声场与折叠保护）、`edm-impact`（电音瞬态与次低频）、`dialogue-room`（对白底噪与早期反射）、`split-sibilance`（分频齿音控制）、`program-delivery`（节目响度交付）、`codec-headroom`（编码余量与采样间峰值）。详见 [Agent 技能说明](docs/agent-skills.md)。
- **在线模型**：在「模型管理」中添加兼容 OpenAI Chat Completions 的服务，内置地址预设包括 OpenAI、DeepSeek、OpenRouter、Ollama、LM Studio、OpenCode Go；选择服务商返回的模型 ID 并验证启用。模型只接收文字与测量摘要，参数与工具仍在本机校验后执行；最多保存 64 个模型配置。
- **降级策略**：连接失败、超时或输出不符合协议时，自动降级到离线模板并继续处理；可回滚的参数复核与事务记录留在本机。
- **处理边界**：导出、视频封装等破坏性操作使用一次性确认；助手的迭代轮数、超时、重试、会话轮数与工具调用预算可在「助手参数」中调整（默认值见 `config/agent.json`）。

### 8. 工作区

- Chromium 下通过 File System Access API 选择输出目录；不支持时回退到文件选择 / 拖拽 / `webkitdirectory` 与逐文件下载。
- 批量队列串行处理音频：解码 → 测量 → 诊断 → 19 段处理 → 导出 WAV → 写入输出目录；支持「诊断驱动参数」或指定内置预设，逐文件展示参数来源与状态。
- 单文件失败不阻塞整批，可随时取消；回退路径不覆盖原文件（同名自动追加序号）。
- 视频容器不进入批量队列，在文件列表中逐个打开处理。

---

## 技术架构

### 分层与依赖方向

```text
UI 层（Vue 3 + TypeScript）     展示、交互与状态绑定
        ↓
应用层（src/app）               导入、流水线、验证、导出、Agent 编排、工作区、视频任务
        ↓
领域核心（src/core）            纯 TypeScript：DSP、测量、诊断、参数、处理、校验、导出
        ↑
Worker 层（src/workers）        测量、处理、可视化、FFmpeg 四个独立 Web Worker
```

- 依赖方向固定为 `UI → app → core`，`core` 不引用 DOM、Vue、Web Audio 或 `window`/`document`（模型传输边界除外且可注入）。
- 测量、19 段处理、频谱计算与 FFmpeg 调用均在 Web Worker 中执行；`Float32Array` 通过 transferable 传递，处理取消信号在块边界检查。
- 流式路径把 WAV 文件与头部交给 Worker，由 Worker 完成分块处理、测量与 WAV 编码，主线程只接收进度与最终 `Blob`。分块阶段的状态可序列化并在块间接力，因此分块与整段结果一致。
- 可视化只计算当前视口；峰值金字塔与频谱缓存按需构建，原声采样在不再使用后可被回收。
- 视频处理依赖 npm 包 `@ffmpeg/core@0.12.10`，由 Vite 打包为本地静态文件并按需在 Worker 中加载，不请求 CDN。
- 构建产物不引用外部脚本或 CDN，`base` 固定为 `./`，可直接部署为静态站点。

### 算法基础

- **FFT / STFT**：radix-2 Cooley-Tukey，默认 FFT 4096，STFT 帧长 4096、hop 1024（支持 2048/4096/8192），分析 / 合成窗为 sqrt-Hann，重叠相加归一化。
- **响度与真峰值**：按 ITU-R BS.1770-4 实现 K 加权、400 ms 积分块（步长 100 ms）与门限；LRA 基于 3 s 短时窗；True Peak 采用 4 倍过采样与 Kaiser 窗 sinc 插值。
- **处理**：17 段闭环 EQ 在 STFT 域施加平滑增益曲线并迭代；多段压缩使用 4 阶 Linkwitz-Riley 分频；峰值收敛按真峰值目标迭代，最终真峰值不超过目标 +0.1 dB。
- **确定性**：输出采样点可计算 FNV-1a 64-bit 指纹，同一输入、参数与版本结果一致。

详见 [算法说明](docs/algorithms.md)、[架构说明](docs/architecture.md) 与 [架构决策](docs/decisions.md)。

### 目录结构

```text
AudioLens/
├─ src/
│  ├─ app/                # 应用层：流水线运行时、会话与布局、Agent 编排、导出、工作区、视频任务
│  │  └─ workspace/       # 工作区队列、文件访问与类型
│  ├─ core/               # 领域核心（纯 TypeScript）
│  │  ├─ audio/           # WAV 编解码、AudioSource、流式来源、容量协商、重采样
│  │  ├─ dsp/             # FFT、STFT、Biquad、K 加权响度、True Peak、频段
│  │  ├─ measure/         # 整段与流式测量
│  │  ├─ diagnose/        # 诊断规则与报告
│  │  ├─ params/          # 参数 Schema、校验、预设、12 个内置预设、消费者表
│  │  ├─ process/         # 19 段处理链、两遍规划、分块阶段
│  │  ├─ verify/          # 前后指标对比与等响度
│  │  ├─ video/           # FFmpeg WASM 桥接、探测、音轨提取、封装与成片校验
│  │  ├─ export/          # WAV 与参数导出、流式 WAV 写入
│  │  ├─ agent/           # 意图、目标、规划、技能、执行器、评估
│  │  ├─ llm/             # 模型协议、网关客户端与遥测
│  │  ├─ modules/         # 模块注册表
│  │  ├─ sdk/             # 插件契约
│  │  └─ visual/          # 峰值金字塔与可视化数据
│  ├─ ui/                 # 视图、组件、布局、i18n、样式、交互原语
│  ├─ workers/            # measure / process / visual / ffmpeg 四个 Worker
│  ├─ App.vue
│  └─ main.ts
├─ config/                # limits、诊断阈值、参考曲线、模块注册表、Agent 默认配置
├─ docs/                  # 架构、算法、限制、预设库、Agent 说明与截图
├─ scripts/               # 构建检查、样片生成、性能与 Agent 检查脚本
├─ tests/                 # unit / contract / e2e / e2e-product / fixtures
├─ public/                # 本地静态资源（内置样片）
├─ index.html
├─ vite.config.ts
├─ package.json
├─ THIRD_PARTY_NOTICES.md
└─ LICENSE
```

---

## 测试与质量

项目中可直接运行的检查脚本（均在 `package.json` 中定义）：

| 命令                       | 说明                                                   |
| -------------------------- | ------------------------------------------------------ |
| `npm run typecheck`        | Vue / TypeScript 类型检查                              |
| `npm run lint`             | ESLint（零警告）                                       |
| `npm run format:check`     | Prettier 格式检查                                      |
| `npm run test:unit`        | Vitest 单元测试与覆盖率                                |
| `npm run test:contract`    | LLM 契约测试                                           |
| `npm run test:e2e`         | Playwright 端到端测试                                  |
| `npm run test:e2e:product` | Playwright 产品端到端测试（Agent、预设、视频、工作区） |
| `npm run perf`             | Node 性能脚本                                          |
| `npm run bench`            | 长音频基准脚本                                         |
| `npm run preset:eval`      | 内置预设客观评估                                       |
| `npm run eval:agent`       | Agent 评测集                                           |
| `npm run agent:check`      | Agent 技能离线检查（执行、复测与撤销）                 |

运行端到端测试前先执行 `npx playwright install chromium`。测试目录分为 `tests/unit`、`tests/contract`、`tests/e2e` 与 `tests/e2e-product`；样片生成与打包脚本见 `package.json` 的 `scripts` 字段。

---

## 隐私与边界

- 音频全程在本机解码、处理与导出；离线模板不发起任何网络请求。
- 启用在线模型时，本机网关仅转发文字摘要（用户输入、诊断与测量指标、参数与意图），不包含音频、PCM、频谱原始数组或真实文件路径。用户手动输入的文字会按原样发送，请勿粘贴密钥或敏感资料。
- 模型密钥只保存于本机服务（Windows 便携服务使用当前用户 DPAPI 加密存储；隔离测试服务使用进程内存），浏览器不持久化密钥，构建产物不含密钥。
- 模型可以提供建议与结构化计划，但参数与工具调用在本机校验后执行；不支持的输出会降级到离线模板。
- 不提供 MP3 导出、分轨、带宽扩展（BWE）、多轨混音或端到端生成模型。

---

## 已知限制

以下为项目当前的客观边界（详见 [docs/limits.md](docs/limits.md)）：

- **输入范围**：仅支持 1–2 声道，采样率 8000–192000 Hz，超过 2 声道拒绝。
- **容量**：不设固定的文件字节数、采样点数或时长拒绝阈值，但受设备可用内存与浏览器解码能力约束。WAV 超出预算时走流式路径；MP3/M4A/MP4 由浏览器整体解码，解码瞬间内存由设备决定。仅在所需内存超预算且流式不可用时才拒绝导入，并提示实际时长、所需内存与预算。
- **测量口径**：LUFS / LRA 计算前重采样到 48 kHz，会引入极小误差；17 段测量是能量分布，不等价于主观音色；参考曲线为固定目标，不针对具体流派自适应。
- **不修复或不承诺修复**：动态被压扁（LRA < 6 LU）只可缓解；演奏不齐、静音比例过高（> 50%）、高频被切断（`hf_cutoff < 16 kHz`）属于不可修；长削波（> 64 采样点）跳过修复并记录 `DECLIP_SKIPPED_LONG_RUN`。目标响度范围为 −24 至 −9 LUFS，不承诺替代专业母带。
- **效果承诺**：只承诺客观指标与可复现性，不承诺修复后主观听感一定变好，也不承诺恢复已经丢失的高频、动态或瞬态细节。
- **视频处理**：视频容器导入不保证能导出 MP4；原视频不能超过 1 GiB（导出时原片与处理后 WAV 合计同样不能超过 1 GiB）；输出只保留第一条非封面视频流与处理后第一条音轨；需人工确认且不覆盖原文件；首次使用需按需加载本地 FFmpeg WASM。
- **工作区**：目录写入依赖 File System Access API；不支持时回退到文件输入与逐个下载。
- **调音助手**：默认离线模板；在线模式依赖开发 / 预览服务器提供的同源本机网关，纯静态托管不包含该网关；技能调音按整曲生效（例如电音技能不单独识别 Drop 段落）。
- **预设**：内置预设的优势基于客观指标与参数设计，不构成主观提升保证。
- **素材**：`public/samples/audiolens-promo.mp4` 为 AudioLens 宣传片，随仓库用于功能演示；其内容不适用项目代码的 MIT 许可证。

---

## 贡献

欢迎通过 Issue 反馈问题或提出建议，也欢迎提交 Pull Request。提交前建议运行 `npm run typecheck`、`npm run lint` 与 `npm run test:unit`。

---

## 许可证

- 项目代码采用 MIT 许可证，见 [LICENSE](LICENSE)。
- 视频处理依赖 `@ffmpeg/core@0.12.10`，其许可为 **GPL-2.0-or-later**；相关声明与许可全文见 [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md) 与 `licenses/GPL-2.0.txt`。

根目录的 MIT 许可不能替代 `@ffmpeg/core` 的 GPL 声明。分发包含 FFmpeg WASM 的构建产物前，请按 `THIRD_PARTY_NOTICES.md` 复核并履行对应的声明与源码提供义务。
