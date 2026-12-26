https://github.com/user-attachments/assets/81b6a086-8b35-4cbd-96d2-51910d9d65d3

# AudioLens（声镜）

**让声音成为你喜欢的样子。** 在日出天台，跟着黑猫边听边调。在夜晚的工作室，让白猫帮你找出录音里的问题，听过前后差别再导出。

[实时调音台](#实时调音台) · [音频工作室](#音频工作室) · [从源码运行](#从源码运行) · [使用手册](docs/live/manual.md) · [版本记录](https://github.com/AAAAAln1/AudioLens/tags)

## 实时调音台

下面三张截图来自 Windows 本机模式。左侧选择音效，中间调节十段均衡器，右侧可以直接告诉助手你想听到什么。

![Windows 本机实时调音台，已选电影预设](docs/screenshots/06-live-console.png)

**第一次用，先试一段熟悉的声音。**

- **网页体验**　从首页进入「实时调音台」，点「试听样片」。戴上耳机、调低音量，点「开启监听」并确认。选「电影」，再用「听原声」和「恢复增强」比较台词与配乐。全程无需开麦或安装驱动。
- **Windows 电脑调音**　如果已有本机开发包，先暂停播放器，再打开 `windows-local/AudioLens.exe`。使用同一副耳机处理电脑声音需自行安装 [VB-CABLE](https://vb-audio.com/Cable/)。检测到可用虚拟线和耳机时，快捷模式默认会自动临时切换普通播放设备，不改通话设备。结束时暂停播放器，点「停止并还原」。若没有恢复，请在 Windows 声音设置中选回原耳机。详见[接线与恢复](docs/live/wiring.md)。

| 想做什么               | 在哪里调                                                              |
| ---------------------- | --------------------------------------------------------------------- |
| 听歌时让主唱更清楚     | 选择「流行」或「纯净人声」，再调人声和低音                            |
| 晚上看剧，减少忽大忽小 | 试试「深夜」，按需要选择轻、标准或强                                  |
| 自己搭配音效           | 从预设开始，细调均衡器，再保存到「我的音效」                          |
| 录制采访或带伴奏的讲话 | 网页端展开「专业调音 · 四路混音」，分别设置人声、音乐、采访和共享通道 |

网页只处理接入页面的音源。Windows「只分析，不试听」保留系统直放，耳机里听到的仍是原声。独占播放或受保护内容可能绕过电脑调音。

<details>
<summary>查看 Windows 进阶均衡器与杂音处理</summary>

可在 10 段和 31 段均衡器之间切换，逐段调整音色。

![进阶均衡器](docs/screenshots/07-live-advanced.png)

在「杂音处理」中调节高通、噪声门、连续降噪和齿音抑制。

![杂音处理](docs/screenshots/08-live-noise.png)

</details>

## 音频工作室

拖入一段录音或视频，先看诊断结果。工作室会标出响度、削波、底噪与频谱偏差，并提示哪些损伤无法恢复。

![工作室参数与调音助手](docs/screenshots/hero-console.png)

1. **导入**　支持 WAV、MP3、M4A，以及带音轨的 MP4、MOV、MKV、WebM。也可以直接试用内置样片。
2. **修复**　从 12 套[场景预设](docs/preset-library.md)中选择一套，一键增强或展开专业参数。支持撤销、重做和查看参数来源。
3. **对比**　用等响度 A/B 试听同一片段，结合处理前后的响度、峰值和频谱决定是否保留。
4. **导出**　保存 WAV 和参数 JSON。视频编码兼容时可以保留原画面、替换音轨并导出 MP4，原文件保持不变。

网页调音台的录音也能送进工作室精修。导入会替换当前工作室文件和编辑历史，请先保存已有成果。

<details>
<summary>查看首页、诊断、对比导出与移动端</summary>

![首页](docs/screenshots/01-home.png)
![诊断结果](docs/screenshots/02-diagnosis.png)
![对比与导出](docs/screenshots/03-result.png)

<img src="docs/screenshots/05-mobile.png" width="340" alt="工作室移动端参数页" />

</details>

## 调音助手

> 歌声靠前一点，低音别动。

网页实时调音台可以先预览调整，再决定是否应用。工作室助手还会复测处理结果，列出修改依据，并保留可撤销记录。

![工作室调音助手](docs/screenshots/04-agent.png)

默认使用离线规则。工作室可通过本机网关连接兼容 OpenAI Chat Completions 的服务。Windows 实时助手的在线建议需要逐次确认。详见[助手技能](docs/agent-skills.md)。

## 从源码运行

使用 Node.js 22.19.0、npm 10+ 和新版 Chrome 或 Edge。在仓库根目录执行以下命令。

```bash
npm ci
npm run dev
```

打开 <http://127.0.0.1:5173/> 即可使用工作室和网页实时调音台。网页构建使用随源码提供的 WASM，无需安装 Rust。

```bash
npm run build:product
npm run preview:product
```

产品预览地址为 <http://127.0.0.1:4174/>。静态部署请完整保留 `dist-product/` 中的 Worker、Worklet、WASM 和样片。实时调音需要 HTTPS 或本机安全上下文。纯静态托管不含在线模型网关。

### 技术架构

| 模块         | 实现                                                                           |
| ------------ | ------------------------------------------------------------------------------ |
| 界面         | Vue 3、TypeScript、Vite，切换模式时保留工作室实例                              |
| 网页实时调音 | AudioWorklet、Rust 编译的 WASM、分段录音与重渲染                               |
| Windows 本机 | Rust、WASAPI、本机控制服务，桌面窗口使用 Tauri 2 和 WebView2                   |
| 工作室       | TypeScript DSP、19 段处理链、Web Worker、长 WAV 分块处理、FFmpeg WASM 视频换轨 |

[架构说明](docs/architecture.md) · [算法说明](docs/algorithms.md) · [Windows 构建](docs/live/build.md) · [本机 API 与 CLI](docs/live/api.md)

### 测试与贡献

欢迎通过 Issue 反馈问题或提交 Pull Request。涉及声音路径时，请说明使用的是网页还是 Windows 本机版，并附上复现步骤。提交前请看[贡献指南](CONTRIBUTING.md)（含 Issue / PR 模板说明）。日常测试以离线模板和模拟上游为主，真实在线模型烟测为可选补充。

```bash
npm run typecheck
npm run lint
npm run test:unit
npm run live:unit
npm run live:contract
```

## 隐私与使用限制

- 音频处理和录音保存在本机。在线模型会收到文字和必要的测量摘要，请勿在对话中输入密钥或敏感资料。
- 系统声音可能包含通知与通话。录音前请取得同意，结束时单独停止录音。紧急静音不会停止原声录制。
- Windows 本机版仍有设备兼容性和异常恢复场景待验证。网页四路混音与本机系统声音录制的分轨方式不同。

[工作室限制](docs/limits.md) · [Live 文档](docs/live/README.md) · [兼容矩阵](docs/live/compatibility.md)

## 许可证

项目自有代码采用 [MIT](LICENSE)。宣传片及其音乐和画面不适用代码许可。VB-CABLE 由第三方提供，未随项目分发。

视频处理使用 `@ffmpeg/core`，适用 [GPL-2.0-or-later](licenses/GPL-2.0.txt)。分发含 FFmpeg WASM 的构建前，请阅读[第三方声明](THIRD_PARTY_NOTICES.md)并履行对应源码提供义务。
