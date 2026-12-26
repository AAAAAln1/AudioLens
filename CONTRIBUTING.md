# 参与 AudioLens

感谢你发现问题或愿意改进 AudioLens。提交前请先看本页，尤其是「测试范围」和「不要提交密钥」。

## 环境

- Node.js **22.19.0**（与 CI、`package.json` 的 engines 一致）
- Windows 11（部分本机音频与 DPAPI 单测只在 Windows 运行；其他系统会跳过）
- 首次安装依赖：`npm ci`

## 常用检查

在仓库根目录执行：

```bash
npm run typecheck
npm run lint
npm run test:unit
npm run test:contract
npm run build
npm run build:product
```

端到端（需要先安装 Playwright 浏览器）：

```bash
npm run test:e2e
npm run test:e2e:product
npx playwright test --config playwright.smoke.config.ts --workers=1
```

`test:unit` 是常规单元测试；`build` 后会执行首屏体积预算。网页和产品两套端到端测试默认全程离线，不访问真实模型，不读取真实模型凭据。

## 真实模型烟测（可选）

日常测试以**离线模板和模拟上游为主，真实在线模型是可选补充**。只有需要确认「模型目录 → 同源 `/api/agent` 网关 → OpenAI 兼容服务 → 本地协议校验」链路时，才运行：

```bash
$env:AGENT_SMOKE_URL = "https://你的服务/v1/chat/completions"
$env:AGENT_SMOKE_MODEL = "你的模型 ID"
$env:AGENT_SMOKE_API_KEY = "只在当前终端设置，切勿写入文件"
npm run agent:smoke
```

- 三个变量任一缺失时脚本会打印 `SKIP` 并以成功退出，**不会发起任何外部请求**。
- 密钥只从环境变量读取，不出现在命令行参数、日志或仓库文件中；脚本会检查模型目录、错误信息和请求体不回显密钥。
- 在 GitHub 上，到 Settings → Secrets and variables → Actions 新建 `AGENT_SMOKE_API_KEY`。随后打开 Actions → **Agent real smoke** → Run workflow，按需修改 `endpoint` 和 `model` 输入（有默认值）。工作流只在手动触发时运行，未配置密钥的贡献者无需理会。
- 烟测使用临时内存目录和同源回环网关发送一条真实请求，检查外发只有文字消息（不含音频、文件字节或密钥），以及模型返回的协议内容经过本地预检后能形成可应用的参数补丁。它不会改动你的音频、系统设备或本机模型目录（只用内存目录，不读写 Windows DPAPI 存储）。

## 报告问题

请使用 Issue 模板，并写清楚：

1. 使用的是**网页版**、**Windows 本机版**，还是网页实时调音台；
2. 版本号或提交（界面右下角 / `git rev-parse --short HEAD`）；
3. 复现步骤、期望结果和实际结果；能附截图或短录音更佳；
4. 报错信息。**不要贴 API Key、完整音频或带个人路径的日志**——请先脱敏。

浏览器兼容问题请告诉我们浏览器及版本（Chromium 为基线，Edge 为兼容性检查；Firefox / WebKit 的结果可注明）。

## 提交 Pull Request

- 从 `main` 或当前开发分支拉分支，一个 PR 聚焦一件事。
- 行为变化请补充或更新对应测试；界面改动请附前后截图，音频链路改动请说明是否影响性能或听感。
- 在 PR 描述中填写模板里的「改了什么 / 为什么 / 如何验证」。涉及音量、设备、录音、安全边界的改动请特别写明。
- 不要把 `artifacts/`、`dist/`、`dist-product/` 或个人环境文件提交进来；不要提交任何密钥。
- 本地检查命令通过后再请求 Review。维护者可能会要求补充真实设备或浏览器验证。

## 文档入口

[README](README.md) · [Live 文档](docs/live/README.md) · [Agent 技能说明](docs/agent-skills.md) · [兼容矩阵](docs/live/compatibility.md)
