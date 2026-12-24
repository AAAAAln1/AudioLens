# AudioLens Desktop · F35

Windows x64 开发构建，未做发行签名。运行时将 `target/release/audiolens-desktop.exe` 和同目录的 `WebView2Loader.dll` 一起保留。DLL 是 GNU 构建的加载器，机器还需要 Microsoft Edge WebView2 Runtime。运行时缺失时会给出微软安装指引，并尝试用默认浏览器打开已验证的 N 页面。加载器文件丢失时 Windows 无法装载 EXE，需要恢复这两个文件。

## 启动

在项目根目录执行。先运行带默认管道的 N，已有实例时直接启动 D。下面指向本次测试从当前源码构建的产品网页。N 的审批终端需保持打开。

```powershell
$node = 'F:\trae_comp\_tools\node-v22.19.0-win-x64\node.exe'
& $node --import tsx scripts/live/native-host.mjs --dist native/desktop/target/product-qpygGZ --no-open
```

另一个终端运行 `native\desktop\target\release\audiolens-desktop.exe`。菜单支持 Ctrl+Shift+B 打开网页、Ctrl+W 隐藏、Ctrl+Q 退出桌面端、Ctrl+= 放大、Ctrl+- 缩小、Ctrl+0 复位。没有活跃音频时，关闭按钮或「隐藏到托盘」直接收起窗口；本机仍在采集、监听或录音时，先提示后台音频将保留，默认选择「取消」留在窗口，只有明确确认才继续隐藏，不能确认本机状态时同样提示。左击托盘或再启动恢复窗口。退出 D 不关闭 N。停用桌面端后可继续使用原本机网页。

`--version` 独立返回版本。`--check-env` 只探测 WebView2 和管道，不开声卡。退出码 0 表示两者可用，2 为参数错误，3 为缺少运行时，4 为未发现可信 N。GUI 程序在 Windows PowerShell 交互控制台直接执行时可能看不到标准输出，使用 Node 捕获输出和退出码。

```powershell
& $node -e 'const r=require(`node:child_process`).spawnSync(`native/desktop/target/release/audiolens-desktop.exe`,[`--check-env`]);console.log(String(r.stdout));process.exitCode=r.status'
```

## 构建与复测

使用项目的 Node 22.19.0 和 `localTools()` 指定的 Rust 1.85.1 GNU。`cargo.mjs` 将 PATH 变更限定在子进程，并在 `target` 分次记录命令和日志。`tools.mjs` 用于缺少 x64 GNU Binutils 的构建机，下载到 `target` 并按固定摘要验证。当前机器已有 GCC 预处理器。`icon.mjs` 可重生成仓内原创图标。

```powershell
& $node native/desktop/tools.mjs
& $node native/desktop/cargo.mjs fmt -- --check
& $node native/desktop/cargo.mjs clippy --release --locked -j 3 --all-targets -- -D warnings
& $node native/desktop/cargo.mjs test --release --locked -j 3
& $node native/desktop/cargo.mjs build --release --locked -j 3
& $node --test tests/live/desktop.test.mjs
```

首次依赖下载后构建可加 `--offline`。桌面联测需交互式 Windows 会话，默认管道及 D 单实例须空闲。测试默认通过 `web.mjs` 用项目原 Vite product 配置生成独立的 `target/product-*`，不会替换根目录网页。也可设置 `AUDIOLENS_DESKTOP_DIST` 指向已构建且含 NativeConsole 的完整网页目录。测试使用真实 `startHost`，拒绝所有开图申请。

## 信任边界

`src/host.rs` 只向固定本机管道发送 `hello`，校验当前用户 SID、管道服务 PID、协议、规范 IPv4 回环源与对应监听 PID。`src/main.rs` 每次导航复查监听归属，只接受同源首页和 `index.html`，拒绝弹窗。网页不获得自定义 Tauri 命令或远端能力，继续使用 N 的审批及同源会话。信任边界为当前 Windows 用户，未对同一用户下的服务做二进制签名认证。D 不代启 N，N 改端口后需退出并重开 D。

## 本次证据与限制

当前打包 EXE SHA-256 为 `1F3005C0CFA5ED18AB3F2F0BF1EFBDD89590D3014D012E6CC5533EF8AACFFC0B`（构建回执 `target/1797844356943-V7gpFC`，退出 0）。加载器 SHA-256 为 `8427B1FC58EC707813E5C0A51EB5D69397BB333250A7B891BE4D3B123F1E0F1C`。

- 方案 A 期间加入后台音频关窗确认：`host.rs` 只读轮询本机状态，`main.rs` 在隐藏或关闭窗口前区分空闲、活跃与未知，活跃或未知时用默认取消的对话框由用户决定，不停止共享 N。Rust 单测 4/4（`target/1797844176727-dOy0ee`）、Clippy（`target/1797844188375-xtd7Uk`）与 release 构建通过；未在真实窗口逐项点击验证该提示。
- 同一源码的另一次 release 构建回执 `target/1797844223290-gyRE0M` 产物散列为 `FCD1E14F96E258D207A89B98A1F46EF6F0F1397B327B502001FB075686CFC5A4`，GNU 链接产物非逐位可复现，未作为打包输入。上一版 EXE 为 `EE6F38DD088A2C97D81B301A9E7AE3CBB6822837CE3F3037A68FBFB15F43449E`，其窗口测试与构建记录仍保留。

- `target/1797782998949-VN9o19` 与 `target/1797783376916-Sb473m` 保留最初两轮 DLL 工具链失败。改用项目内 x64 Binutils 后构建通过。
- `target/1797784234372-vRZCFZ` 为 Rust 单测，`target/1797784294050-ax2JR9` 为 Clippy，`target/1797784627763-g3w1Bp` 为最终锁定离线构建。
- 第一轮窗口测试误断言页面含英文品牌名，实际标题为中文。改为检查 N 注入标记。`target/desktop-ui-1.tap` 使用当前源码，`target/desktop-ui-2.tap` 复测最终 EXE。WebView2 159.0.4402.72，真实窗口可访问性树有页面按钮，缩放断言检查原生菜单及标题读回，未测像素布局。
- F35 整体验收仍阻塞。未开启真实音频，未验证 OUT07 多端事务、PCM 连续性、T07 完整视觉矩阵、T09 故障、T10 全次数和 T11 压力。托盘点击和物理快捷键待人工验证。缺少运行时仅用测试进程环境变量模拟探测，未卸载运行时或触发外部浏览器回退。需要授权测试环境完成这些项目。
