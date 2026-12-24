# APO 安装前核查、安装与卸载/回滚（Windows）

**当前状态：未实机加载验证。** 本工具用于自研 Windows APO（`native/apo/`，CLSID `{A75DDA11-5248-42DC-91CD-0D22BF70B131}`）的安装前只读核查、默认只预演、人工授权后安装与按 journal 回滚。默认既不复制文件、不注册 COM、不写注册表、不改端点属性，也不重启音频服务或改系统设置。签名或许可条件未满足时不得宣称开箱可用。

## 1. 文件与职责

| 文件 | 职责 |
| --- | --- |
| `scripts/windows/apo-common.ps1` | 常量、日志、JSON、注册表值记录（保留类型）、读取/写入辅助、值比较与卸载冲突纯逻辑；dot-source 下面两个只读诊断文件 |
| `scripts/windows/apo-inspect-dll.ps1` | 只读静态解析 DLL：PE 导出表与 Authenticode 签名状态 |
| `scripts/windows/apo-inspect-system.ps1` | 只读检查：端点清单与 MixFormat/WAVEFORMATEX、FX 关联、CLSID 占用、签名策略、音频服务、事件日志、环境 |
| `scripts/windows/apo-preflight.ps1` | 只读核查入口：管理员/Windows 版本、`audiodg` 与音频服务、端点、FX 完整备份、CLSID、DLL 签名与导出、签名策略、事件日志 |
| `scripts/windows/apo-install.ps1` | 默认 `-DryRun`；闸门校验与预演报告；闸门全部通过且显式 `-Apply -ConfirmInstall` 才调用写入引擎 |
| `scripts/windows/apo-install-write.ps1` | 正式写入引擎（仅由 `apo-install.ps1` 调用）：journal/备份、复制 DLL、COM 注册、FX 写入、读回验证与失败自动回滚 |
| `scripts/windows/apo-uninstall.ps1` | 默认 `-DryRun`；按 journal 只撤销本次拥有且用户未再修改的项，冲突不覆盖并报告 |
| `scripts/windows/tests/apo-common.tests.ps1` | 离线纯逻辑测试（不修改系统，只读静态解析 DLL） |

## 2. 参数、安全闸门与退出码

### 2.1 通用退出码

| 退出码 | 含义 |
| --- | --- |
| `0` | 预演无阻断/无冲突；或 `-Apply` 完成并读回验证通过 |
| `1` | 脚本未预期异常 |
| `2` | 前置闸门/参数/授权确认/journal 校验未通过，**未修改任何状态** |
| `3` | 安装失败且已自动回滚并验证；或卸载存在冲突项（默认跳过、不覆盖） |
| `4` | 安装失败且回滚不完整；或卸载写入/读回失败，需人工恢复 |

### 2.2 `apo-preflight.ps1`

参数：`-OutputDir`（默认 `artifacts\apo-install-preflight\<时间戳>\`）、`-DllPath`（默认 `native\target\debug\audiolens_apo.dll`）、`-EndpointId`（可选，传入完整端点 ID 时做单端点深度判定）。只读，无写入系统动作。

输出：`preflight.json`（检查项、阻断原因、端点摘要）、`fx-backup-<时间戳>.json`（全部 Render/Capture 端点的 `Properties` 与 `FxProperties` 值及一级子键的完整只读备份）。

### 2.3 `apo-install.ps1`

参数：`-DryRun`（默认行为）、`-Apply`、`-ConfirmInstall`、`-EndpointId`、`-DllPath`、`-FxSlot`（`StreamEffect` 默认，可选 `ModeEffect`/`EndpointEffect`）、`-AcceptVendorFxCoexist`（默认关闭）、`-InstallDir`（默认 `%ProgramFiles%\AudioLens\APO`）、`-StateDir`（默认 `artifacts\apo-install-journal`）、`-OutputDir`；支持 `-WhatIf`（强制只读预演，仍只写项目内报告）。

**只有显式 `-Apply -ConfirmInstall -EndpointId <完整端点ID> -DllPath <dll路径>` 才进入写入路径。** 写入前闸门（dry-run 与 apply 使用同一套判定，任一 blocker 即退出码 2）：

- 管理员权限；Windows Build ≥ 19041；
- DLL 存在；PE 为 x64 DLL 且必需导出齐全（`DllGetClassObject`、`DllCanUnloadNow`、`DllRegisterServer`、`DllUnregisterServer`、`AudioLensSetControl`、`AudioLensGetReceipt`）；
- **Authenticode 签名状态必须为 `Valid` 且受当前系统信任**；未签名（`NotSigned`）或签名不受信任一律阻断。脚本不关闭签名检查、不启用测试签名、不依赖测试签名；
- 目标 CLSID 在 HKLM/HKCU Classes 中未被占用；
- 目标端点 ID 合法、存在、处于活动状态且为 Render；端点 `FxProperties` 键存在；
- 目标 FX 槽（默认 `PKEY_FX_StreamEffectClsid`，即 `{d04e05a6-594b-4fb6-a80d-01af5eed7d1d},5`）为空或不存在；已有非零 CLSID 则阻断，绝不覆盖；
- 端点存在其他厂商 FX 关联（如 Realtek 的 CompositeFX `REG_MULTI_SZ`、NVIDIA/FxSound 的 Stream/Mode 槽）时默认阻断；仅在人工评审后显式 `-AcceptVendorFxCoexist` 才降级为警告，且脚本仍不改写这些值；
- 目标安装文件不存在不同哈希的既有文件（不覆盖未知文件）；
- 警告项：标准 APO 加载依赖驱动包/签名；脚本不重启音频服务、不改默认播放/通信设备。

写入顺序：`1-backup` 写时间戳 journal 与完整备份 → `2-copy-dll` 复制并校验 SHA-256 → `3-register-com` 先试 `regsvr32 /s`，失败时回退为写入标准 COM 注册表项 `InprocServer32`/`ThreadingModel=Both` → `4-write-fx` 写入前复检并写目标 FX 值 → `5-verify` 整体读回。任一步失败按已执行步骤逆序回滚（FX 还原/删除、删除本次创建的 CLSID 键、仅在哈希一致时删除复制的 DLL）并逐项读回验证；结果记入 journal 与 `install-result.json`。

### 2.4 `apo-uninstall.ps1`

参数：`-DryRun`、`-Apply`、`-ConfirmUninstall`、`-JournalPath`（默认取 `artifacts\apo-install-journal` 下最新 `completed` journal）、`-StateDir`、`-OutputDir`；支持 `-WhatIf`。

校验：journal 的 `ownership.owned_by`、`status`（`in_progress` 拒绝自动处理）、CLSID、`fx_writes` 值名仅允许 `PKEY_FX_*`、端点 `FxProperties` 路径必须在 `MMDevices\Audio\(Render|Capture)\{guid}\FxProperties` 内。逐项对比安装前值、安装后应读回值与当前值：

- 当前仍等于安装后值 → 恢复原值（原值不存在则删除）并读回验证；
- 当前已等于原值 → 无需操作；
- 当前被用户/系统再次修改 → 判冲突，**默认不覆盖**，报告并退出码 3；
- COM 仅在 `InprocServer32` 仍指向本次安装 DLL 时删除本次创建的 CLSID 键；文件仅在 SHA-256 与 journal 记录一致时删除；
- `-Apply` 必须同时传 `-ConfirmUninstall` 且需管理员权限。

## 3. 预演与自测命令

在项目根目录 `F:\trae_comp\AudioLens` 的 PowerShell 中执行（均不修改系统）：

```powershell
# 语法解析检查（PowerShell 5.1）
Get-ChildItem scripts\windows -Recurse -Filter *.ps1 | ForEach-Object {
  $t = $null; $e = $null
  [System.Management.Automation.Language.Parser]::ParseFile($_.FullName, [ref]$t, [ref]$e) | Out-Null
  "{0}: {1} parse errors" -f $_.Name, $e.Count
}

# 1) 只读核查与完整备份（端点 ID 以现场 preflight 输出为准）
powershell.exe -NoProfile -ExecutionPolicy Bypass -File scripts\windows\apo-preflight.ps1 `
  -EndpointId "{0.0.0.00000000}.{eebb7aef-7fff-4613-af65-20cae2fb928c}"

# 2) 安装预演（默认即 -DryRun；报告写入 artifacts\apo-install-preflight\<时间戳>\install-dryrun.json）
powershell.exe -NoProfile -ExecutionPolicy Bypass -File scripts\windows\apo-install.ps1 -DryRun `
  -EndpointId "{0.0.0.00000000}.{eebb7aef-7fff-4613-af65-20cae2fb928c}" `
  -DllPath "native\target\debug\audiolens_apo.dll"

# 3) 卸载预演（无 journal 时退出码 2；有 journal 时按当前值给出 restore/remove/nochange/conflict）
powershell.exe -NoProfile -ExecutionPolicy Bypass -File scripts\windows\apo-uninstall.ps1 -DryRun `
  -JournalPath "artifacts\apo-install-journal\<journalId>\journal.json"

# 4) 离线纯逻辑测试（结果写入 artifacts\apo-install-preflight\tests\<时间戳>\unit-results.json）
powershell.exe -NoProfile -ExecutionPolicy Bypass -File scripts\windows\tests\apo-common.tests.ps1
```

`-WhatIf` 示例：`apo-install.ps1 -Apply -ConfirmInstall -WhatIf ...` 或 `apo-uninstall.ps1 -Apply -ConfirmUninstall -WhatIf ...`，强制只读预演（仍只写项目内报告）。

## 4. 正式安装与回滚命令（需用户审核授权后由管理员人工执行）

**当前机器不满足执行条件，以下命令预期会被前置闸门拦截（退出码 2，零系统改动）：** 当前进程非管理员、DLL 未签名、Realtek 耳机端点存在 CompositeFX 厂商关联。只有在用户审核并补齐条件（管理员、受信任签名的 DLL、确认端点/共存策略）后才可能进入写入路径：

```powershell
# 管理员 PowerShell；仅在用户明确授权后执行
powershell.exe -NoProfile -ExecutionPolicy Bypass -File scripts\windows\apo-install.ps1 `
  -Apply -ConfirmInstall `
  -EndpointId "{0.0.0.00000000}.{eebb7aef-7fff-4613-af65-20cae2fb928c}" `
  -DllPath "F:\trae_comp\AudioLens\native\target\debug\audiolens_apo.dll"

# 如人工评审接受与厂商 FX 共存且目标槽为空，才可显式追加 -AcceptVendorFxCoexist（默认不建议）

# 卸载/回滚（管理员 PowerShell；journal 路径见安装输出）
powershell.exe -NoProfile -ExecutionPolicy Bypass -File scripts\windows\apo-uninstall.ps1 `
  -Apply -ConfirmUninstall `
  -JournalPath "artifacts\apo-install-journal\<journalId>\journal.json"
```

安装后脚本只验证自身写入（DLL 哈希、`InprocServer32`、FX 值），**不宣称 `audiodg` 已加载**；需由用户在批准范围内手动重启音频服务/重新枚举端点后另行实机验证，若未观察到处理则按卸载流程回滚。

## 5. 会改哪些系统位置

| 位置 | 内容 | 回滚方式 |
| --- | --- | --- |
| `%ProgramFiles%\AudioLens\APO\audiolens_apo.dll` | 安装时复制（仅当目标不存在） | 仅当文件 SHA-256 与 journal 一致时删除；空目录一并移除 |
| `HKLM\SOFTWARE\Classes\CLSID\{A75DDA11-5248-42DC-91CD-0D22BF70B131}` 及 `\InprocServer32` | `regsvr32` 失败（见第 6 节）后回退写入：默认值 `AudioLens APO`、`InprocServer32` 默认值为 DLL 路径、`ThreadingModel=Both` | 仅当 `InprocServer32` 仍指向本次 DLL 且安装前未占用时删除本次键 |
| `HKLM\SOFTWARE\Microsoft\Windows\CurrentVersion\MMDevices\Audio\Render\{guid}\FxProperties` | 仅写一个目标值，默认 `{d04e05a6-594b-4fb6-a80d-01af5eed7d1d},5 = {A75DDA11-5248-42DC-91CD-0D22BF70B131}`（`-FxSlot` 可改 6/7）；仅当目标槽为空 | 按 journal 还原原值记录（含类型/二进制）或删除本次新增值；读回验证 |
| `artifacts\apo-install-journal\<时间戳>-<id>\` | `journal.json`、`backup-endpoint-fx.json`、`backup-endpoint-properties.json`、`backup-clsid.json`、`backup-target-file.json`、`install-result.json`、`uninstall-<stamp>.json` | 保留作审计证据 |

**不修改**：其他厂商 FX 值（含 CompositeFX/Offload）、其他端点、默认播放/默认通信设备、系统签名检查/测试签名/代码完整性策略、音频服务配置；不自动重启音频服务；不安装驱动包。

## 6. 签名、许可与费用现状

- 当前 `native\target\debug\audiolens_apo.dll` 为 **未签名（NotSigned）**；`DllRegisterServer`/`DllUnregisterServer` 返回 `E_NOTIMPL`（不写系统），因此 `regsvr32` 预期失败并回退到直接写标准 COM 注册表项；这不改变未签名 APO 不会被音频引擎正常加载的事实。脚本不会关闭签名检查、不会启用或依赖测试签名。
- Windows 11 上第三方 APO 的正式加载依赖驱动包（INF）与受信任/微软签名（如 WHQL/Attestation）；本仓库未提供驱动包，也未购买/配置任何代码签名证书、EV 证书或微软硬件签名服务，费用未询价。没有这些条件时不得宣称可分发或开箱可用。
- 项目自有代码采用根目录 `LICENSE` 的 MIT 许可；本工具只调用 Windows 自带只读管理能力，未引入新的第三方依赖，不复制 FxSound 或厂商驱动/代码/算法/预设。

## 7. 已知限制

- **未实机加载验证**：没有执行过真实安装、COM 注册、FX 写入、音频服务重启或听感测试；`audiodg` 是否加载、处理哪些路径（共享/独占/原始/受保护内容）均未验证。
- **手工注册不是标准 APO 安装**：标准路径需要 INF 驱动包 + 微软签名并写入驱动存储；本脚本的手工 COM+FX 注册仅供隔离验证，不保证被系统音频服务采纳，也不替代驱动包。
- **Realtek 厂商 FX 共存策略**：本机 Realtek 耳机/扬声器端点存在 CompositeFX（`REG_MULTI_SZ`，pid 13/14/15/19/20）等厂商关联；NVIDIA 端点占用 Stream/Mode 槽，FxSound 端点占用 5/6/7/11/12 槽。脚本不覆盖任何既有值，目标槽非空直接阻断，存在其他厂商 FX 默认阻断（`-AcceptVendorFxCoexist` 仅放宽此项，共存效果未验证）。
- **FX 写入生效**：脚本不自动重启音频服务，可能需要用户手动重启/重新枚举端点；端点拔插或驱动更新后端点 ID 可能变化。
- **卸载冲突**：安装后用户或系统再次修改相关值会判冲突并跳过，不覆盖；DLL 被占用时删除可能失败（退出码 4，需手动恢复）。

## 8. 手动恢复步骤

1. 暂停播放器/会议等占用音频的应用；不要删除或覆盖任何厂商 FX 值。
2. 打开 journal 目录（`artifacts\apo-install-journal\<id>\`），查看 `journal.json`、`backup-endpoint-fx.json` 与 `backup-endpoint-properties.json`，确认本次写入的端点、值名、原值与安装后值。
3. 恢复端点 FX：若 journal 的 `before` 为 `null`，删除 `HKLM\SOFTWARE\Microsoft\Windows\CurrentVersion\MMDevices\Audio\Render\{guid}\FxProperties` 下对应值（默认 `{d04e05a6-594b-4fb6-a80d-01af5eed7d1d},5`）；若 `before` 有原值，按备份记录的类型与原值还原。不要改动其他值。
4. 清理 COM：若 `HKLM\SOFTWARE\Classes\CLSID\{A75DDA11-5248-42DC-91CD-0D22BF70B131}\InprocServer32` 默认值仍指向本工具安装的 DLL，且 journal 记录该键由本次安装创建，则删除 `InprocServer32` 与 CLSID 键；若指向其他路径则保留并报告。
5. 删除文件：仅当 `%ProgramFiles%\AudioLens\APO\audiolens_apo.dll` 的 SHA-256 与 journal 记录一致时删除该文件，再删除空目录。
6. 手动重启音频服务或在获准后重启系统，重新运行 `apo-preflight.ps1`（只读）核对 FX/CLSID 状态，并用低音量本机素材确认原声恢复。未恢复项保留原值、当前值与下一步，不宣称回滚成功。

## 9. 本次只读自测记录（2026-12-22）

环境：Windows 11 家庭中文版 Build 22621，PowerShell 5.1.22621.4391，当前进程非管理员；`audiodg` 与 `Audiosrv`/`AudioEndpointBuilder` 运行中；目标 CLSID 未被占用；DLL 未签名（SHA-256 `807a95cc…`）；活动 Realtek 耳机端点 `{0.0.0.00000000}.{eebb7aef-7fff-4613-af65-20cae2fb928c}`（2ch/48kHz/32bit）存在 CompositeFX 厂商值，NVIDIA `{36a04030-…}` 占用 Stream/Mode 槽，FxSound `{b91ad572-…}` 占用 5/6/7/11/12 槽。

自测产物目录：`artifacts\apo-install-preflight\final-selftest-20261222\`（含 `part1-results.json`、`part2-results.json`、`parse-results.json` 及各次日志/报告/备份；共享库拆分后已重新运行解析、逻辑测试与预演复验）。

| 自测项 | 退出码 | 结果说明 |
| --- | --- | --- |
| 8 个 `.ps1` 文件 PowerShell 5.1 语法解析 | 0 | 全部 0 parse errors（单文件均 ≤ 500 行；见 `parse-results.json`） |
| `apo-preflight.ps1`（Realtek 耳机） | 2 | 11 通过 / 1 警告 / 3 阻断（非管理员、DLL 未签名、厂商 FX 共存）；写出 51 个端点的完整备份 |
| `apo-install.ps1 -DryRun`（Realtek 耳机） | 2 | 3 阻断；`system_changes_made=0` |
| `apo-install.ps1 -DryRun -AcceptVendorFxCoexist` | 2 | 厂商共存降级为警告，仍剩 2 阻断（管理员、未签名） |
| `apo-install.ps1 -DryRun`（NVIDIA HZ27QIS） | 2 | 4 阻断，增加 `fx_target_slot`（Stream 槽已有厂商 CLSID） |
| `apo-install.ps1 -Apply -ConfirmInstall`（非管理员/未签名） | 2 | 前置闸门拒绝；无 journal、无文件、无 CLSID 键 |
| `apo-install.ps1 -Apply`（缺 `-ConfirmInstall`） | 2 | 拒绝执行 |
| `apo-install.ps1 -Apply -ConfirmInstall -WhatIf` | 2 | 按只读预演处理，仅写项目内报告 |
| `apo-uninstall.ps1 -DryRun`（无变化 fixture） | 0 | 全部 `nochange`，无冲突 |
| `apo-uninstall.ps1 -DryRun`（冲突 fixture） | 3 | 当前 FX 值与安装后值不同，判 `conflict`，不覆盖 |
| `apo-uninstall.ps1 -DryRun`（非法路径/无 journal） | 2 | 路径校验/缺少 journal 阻断 |
| `apo-uninstall.ps1 -Apply`（缺 `-ConfirmUninstall`） | 2 | 拒绝执行 |
| `apo-uninstall.ps1 -Apply -ConfirmUninstall -WhatIf` | 0 | 只读预演，无系统改动 |
| `tests\apo-common.tests.ps1` | 0 | 12 项全部通过（端点解析、记录比较、冲突判定、JSON 往返、格式/PE 解析等） |
| 事后只读核对 | — | `artifacts\apo-install-journal` 不存在、`%ProgramFiles%\AudioLens` 不存在、目标 CLSID 未注册、`audiodg` PID 仍为 11312 |

**未执行、等待人工授权后验证：** 真实 `-Apply` 安装（需管理员 + 受信任签名 DLL + 端点/共存授权）、`audiodg` 实际加载与听感、音频服务重启、真实卸载写回读验证。
