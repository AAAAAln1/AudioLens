#requires -Version 5.1
<#
.SYNOPSIS
    AudioLens APO 安装脚本：默认只预演（-DryRun），只有显式
    -Apply -ConfirmInstall -EndpointId <完整端点ID> -DllPath <dll路径> 才写入系统。

.DESCRIPTION
    安全闸门（任一不满足即阻断，不写入任何状态）：
      - 管理员权限；Windows Build >= 19041；
      - DLL 存在、PE 导出齐全；Authenticode 签名有效且受当前系统信任（未签名/不受信任一律中止，
        不关闭签名检查、不启用测试签名）；
      - 目标 CLSID 未被占用；目标端点存在、活动且为 Render；
      - 目标 FX 槽为空（不覆盖既有值）；端点存在其他厂商 FX 关联时默认阻断，
        仅在人工评审后显式传 -AcceptVendorFxCoexist 才降级为警告；
      - 目标安装位置不存在不同哈希的既有文件（不覆盖未知文件）。

    写入步骤：先写时间戳 journal 与完整备份；复制 DLL；注册 COM（先试 regsvr32，
    失败时回退为写入标准 InprocServer32 注册表键）；写入端点 FX 关联并读回验证。
    任一步失败按已执行步骤逆序回滚并读回验证；脚本不重启音频服务、不改默认播放/通信设备。

    退出码：0=预演无阻断或安装完成；2=被闸门拦截/用法缺失（未修改系统）；
            3=安装失败且已自动回滚并验证；4=安装失败且回滚不完整（需人工恢复）；1=脚本异常。
#>
[CmdletBinding(SupportsShouldProcess = $true)]
param(
    [switch]$DryRun,
    [switch]$Apply,
    [switch]$ConfirmInstall,
    [string]$EndpointId,
    [string]$DllPath,
    [ValidateSet('StreamEffect', 'ModeEffect', 'EndpointEffect')]
    [string]$FxSlot = 'StreamEffect',
    [switch]$AcceptVendorFxCoexist,
    [string]$InstallDir,
    [string]$StateDir,
    [string]$OutputDir
)

$ErrorActionPreference = 'Stop'
try { [Console]::OutputEncoding = [System.Text.Encoding]::UTF8 } catch { }

. (Join-Path $PSScriptRoot 'apo-common.ps1')
. (Join-Path $PSScriptRoot 'apo-install-write.ps1')

try {
    $repoRoot = Get-AudioLensRepoRoot
    $stamp = New-AudioLensStamp
    $location = (Get-Location).ProviderPath
    $whatIf = [bool]$WhatIfPreference
    # 已捕获 -WhatIf 意图；关闭偏好以免只读查询与项目内报告写入被 WhatIf 模拟。
    $WhatIfPreference = $false
    $effectiveApply = ([bool]$Apply) -and (-not [bool]$DryRun) -and (-not $whatIf)

    if (-not [string]::IsNullOrWhiteSpace($OutputDir)) {
        if (-not [System.IO.Path]::IsPathRooted($OutputDir)) {
            $OutputDir = [System.IO.Path]::GetFullPath((Join-Path $location $OutputDir))
        }
    } else {
        $OutputDir = Join-Path $repoRoot "artifacts\apo-install-preflight\$stamp"
    }
    if ([string]::IsNullOrWhiteSpace($StateDir)) {
        $StateDir = Join-Path $repoRoot 'artifacts\apo-install-journal'
    } elseif (-not [System.IO.Path]::IsPathRooted($StateDir)) {
        $StateDir = [System.IO.Path]::GetFullPath((Join-Path $location $StateDir))
    }
    if ([string]::IsNullOrWhiteSpace($InstallDir)) {
        $InstallDir = Join-Path $env:ProgramFiles 'AudioLens\APO'
    } elseif (-not [System.IO.Path]::IsPathRooted($InstallDir)) {
        $InstallDir = [System.IO.Path]::GetFullPath((Join-Path $location $InstallDir))
    }
    $targetDll = Join-Path $InstallDir 'audiolens_apo.dll'
    if (-not [string]::IsNullOrWhiteSpace($DllPath)) {
        if (-not [System.IO.Path]::IsPathRooted($DllPath)) {
            $DllPath = [System.IO.Path]::GetFullPath((Join-Path $location $DllPath))
        }
    } elseif (-not $effectiveApply) {
        $DllPath = Join-Path $repoRoot 'native\target\debug\audiolens_apo.dll'
    }

    $slot = @($script:AL_FX_SLOTS | Where-Object { $_.label -ieq $FxSlot })[0]
    $clsidPath = "SOFTWARE\Classes\CLSID\$script:AL_CLSID_BRACED"
    $inprocPath = "$clsidPath\InprocServer32"

    Write-Al ("AudioLens APO 安装脚本 · 模式={0}" -f $(if ($effectiveApply) { 'APPLY（人工授权写入）' } else { 'DRY-RUN（只读预演）' })) -Level 'HEAD'
    if ($whatIf) { Write-Al '检测到 -WhatIf：强制按只读预演处理，不写入任何系统状态。' -Level 'WARN' }
    if ([bool]$Apply -and [bool]$DryRun) { Write-Al '同时给出 -Apply 与 -DryRun：按预演处理，且记为用法错误。' -Level 'WARN' }

    # ------------------------------------------------------------------
    # 前置闸门（只读）
    # ------------------------------------------------------------------
    $gates = New-Object System.Collections.ArrayList
    $addGate = {
        param([string]$Id, [string]$Title, [string]$Status, [string]$Detail, $Evidence = $null)
        $item = [ordered]@{ id = $Id; title = $Title; status = $Status; detail = $Detail; evidence = $Evidence }
        [void]$gates.Add($item)
        $level = 'INFO'
        if ($Status -eq 'pass') { $level = 'OK' }
        elseif ($Status -eq 'warn') { $level = 'WARN' }
        elseif ($Status -eq 'blocker') { $level = 'BLOCK' }
        Write-Al "$Title：$Detail" -Level $level
    }

    Write-Al '前置闸门（只读）' -Level 'HEAD'
    $environment = Get-EnvironmentSnapshot

    if ([bool]$Apply -and [bool]$DryRun) {
        & $addGate 'usage' '参数用法' 'blocker' '-Apply 与 -DryRun 不能同时使用。'
    } elseif ($effectiveApply -and -not [bool]$ConfirmInstall) {
        & $addGate 'usage_confirm' '授权确认' 'blocker' '拒绝执行 -Apply：必须显式同时传入 -ConfirmInstall，确认已获得用户授权。'
    } elseif ($effectiveApply -and ([string]::IsNullOrWhiteSpace($EndpointId) -or [string]::IsNullOrWhiteSpace($DllPath))) {
        & $addGate 'usage_args' '必需参数' 'blocker' '-Apply 需要显式 -EndpointId <完整端点ID> 与 -DllPath <dll路径>。'
    } else {
        & $addGate 'usage' '参数用法' 'pass' '参数用法检查通过。'
    }

    if ($environment.is_administrator) {
        & $addGate 'admin' '管理员权限' 'pass' '当前进程为管理员。'
    } else {
        & $addGate 'admin' '管理员权限' 'blocker' '当前进程不是管理员：正式安装需要管理员权限，已阻断。'
    }
    if ($null -ne $environment.os_build -and $environment.os_build -ge 19041) {
        & $addGate 'windows_version' 'Windows 版本' 'pass' ("Build {0}（{1}）。" -f $environment.os_build, $environment.os_caption)
    } else {
        & $addGate 'windows_version' 'Windows 版本' 'blocker' ("Build {0} 低于 19041。" -f $environment.os_build)
    }

    $dll = Get-DllSigningReport -Path $DllPath
    if (-not $dll.exists) {
        & $addGate 'dll_file' 'DLL 文件' 'blocker' "未找到 DLL：$DllPath"
    } else {
        & $addGate 'dll_file' 'DLL 文件' 'pass' ("存在，{0} 字节，SHA-256={1}" -f $dll.length, $dll.sha256)
        $pe = $dll.pe
        if ($null -ne $pe -and $pe.parsed -and $pe.is_dll -and $pe.machine -eq '0x8664' -and $pe.missing_required.Count -eq 0) {
            & $addGate 'dll_exports' 'DLL 导出与架构' 'pass' ("PE 解析成功，machine={0}，导出齐全。" -f $pe.machine)
        } else {
            & $addGate 'dll_exports' 'DLL 导出与架构' 'blocker' 'DLL 不是可用的 x64 DLL 或缺少必需导出。'
        }
        if ($dll.is_trusted -and $dll.signature_status -eq 'Valid') {
            & $addGate 'dll_signature' 'DLL 数字签名' 'pass' ("签名有效且受信任；签名者：{0}" -f $dll.signer_subject)
        } else {
            & $addGate 'dll_signature' 'DLL 数字签名' 'blocker' ("签名状态={0}。未签名或签名不受信任的 APO 不会被音频引擎正常加载；本脚本不关闭签名检查、不启用测试签名，默认中止。请先由用户提供受信任签名的 DLL。" -f $dll.signature_status)
        }
    }

    $clsidReport = Get-ClsidRegistrationReport -ClsidBraced $script:AL_CLSID_BRACED
    if ($clsidReport.occupied) {
        & $addGate 'clsid_free' 'CLSID 占用' 'blocker' ("目标 CLSID 已被占用：" + (@($clsidReport.entries | ForEach-Object { $_.key }) -join '；'))
    } else {
        & $addGate 'clsid_free' 'CLSID 占用' 'pass' "目标 CLSID $script:AL_CLSID_BRACED 未被占用。"
    }

    $endpointInfo = $null
    $endpoint = $null
    $beforeFxRecord = $null
    $fxKeyExists = $false
    $afterFxRecord = [ordered]@{ name = $slot.value_name; kind = 'string'; data = $script:AL_CLSID_BRACED }
    if ([string]::IsNullOrWhiteSpace($EndpointId)) {
        & $addGate 'endpoint' '目标端点' 'blocker' '未指定 -EndpointId。请先用 apo-preflight.ps1 查看完整端点 ID。'
    } else {
        $endpointInfo = Get-EndpointIdInfo -EndpointId $EndpointId
        if ($null -eq $endpointInfo) {
            & $addGate 'endpoint' '目标端点' 'blocker' "无法解析完整端点 ID：$EndpointId"
        } else {
            foreach ($candidate in @(Get-AudioEndpointInventory)) {
                if ($candidate.full_id -ieq $endpointInfo.full_id) { $endpoint = $candidate; break }
            }
            if ($null -eq $endpoint) {
                & $addGate 'endpoint' '目标端点' 'blocker' "未找到端点 $($endpointInfo.full_id)"
            } elseif ($endpoint.flow -ne 'Render' -or -not $endpoint.is_active) {
                & $addGate 'endpoint' '目标端点' 'blocker' ("端点状态={0}，flow={1}；仅支持活动 Render 端点。" -f $endpoint.state_name, $endpoint.flow)
            } else {
                & $addGate 'endpoint' '目标端点' 'pass' ("{0} · {1} · {2} · 活动 Render" -f $endpoint.full_id, $endpoint.name, $endpoint.device_desc)
                $fxPath = $endpointInfo.fx_registry_path
                $fxKeyExists = Test-LocalMachineKeyExists -KeyPath $fxPath
                if (-not $fxKeyExists) {
                    & $addGate 'fx_key_exists' '端点 FxProperties 键' 'blocker' "端点缺少 FxProperties 注册表键：HKLM\$fxPath；本脚本不创建未知端点 FX 键。"
                } else {
                    & $addGate 'fx_key_exists' '端点 FxProperties 键' 'pass' "存在：HKLM\$fxPath"
                }
                $beforeFxRecord = Get-RegistryValueRecord -KeyPath $fxPath -Name $slot.value_name
                $chosenClsids = @(Get-RegistryRecordClsids -Record $beforeFxRecord)
                if ($chosenClsids.Count -gt 0) {
                    & $addGate 'fx_target_slot' '目标 FX 槽为空' 'blocker' ("$($slot.name)（$($slot.value_name)）已有 CLSID：$($chosenClsids -join ';')；本脚本不覆盖既有 FX 关联。")
                } else {
                    & $addGate 'fx_target_slot' '目标 FX 槽为空' 'pass' "$($slot.name) 为空或不存在，可写入且不覆盖既有 CLSID。"
                }
                $otherVendor = @($endpoint.fx_summary.occupied_vendor_fx | Where-Object { $_.name -ine $slot.value_name })
                if ($otherVendor.Count -gt 0) {
                    $vendorText = @($otherVendor | ForEach-Object { "$($_.name)=$($_.clsids -join ';')" }) -join ' | '
                    if ($AcceptVendorFxCoexist) {
                        & $addGate 'fx_vendor_coexist' '厂商 FX 共存' 'warn' "已显式 -AcceptVendorFxCoexist：保留且不改写其他厂商 FX 值；共存效果未实机验证：$vendorText" $otherVendor
                    } else {
                        & $addGate 'fx_vendor_coexist' '厂商 FX 共存' 'blocker' "端点存在其他厂商 FX 关联，本脚本不覆盖但共存未验证；默认阻断（人工评审后可显式传 -AcceptVendorFxCoexist）：$vendorText" $otherVendor
                    }
                } else {
                    & $addGate 'fx_vendor_coexist' '厂商 FX 共存' 'pass' '未发现其他厂商 FX 关联。'
                }
            }
        }
    }

    $targetFileExists = Test-Path -LiteralPath $targetDll -PathType Leaf
    if ($targetFileExists) {
        $existingHash = $null
        try { $existingHash = (Get-FileHash -LiteralPath $targetDll -Algorithm SHA256 -ErrorAction Stop).Hash.ToLowerInvariant() } catch { $existingHash = $null }
        if ($null -ne $dll.sha256 -and $existingHash -eq $dll.sha256) {
            & $addGate 'install_target' '安装目标位置' 'warn' "目标位置已有相同哈希文件：$targetDll；不会重复复制，卸载也不会删除既有文件。"
        } else {
            & $addGate 'install_target' '安装目标位置' 'blocker' "目标位置已存在不同内容的文件：$targetDll；本脚本不覆盖未知文件。"
        }
    } else {
        & $addGate 'install_target' '安装目标位置' 'pass' "目标位置不存在既有文件：$targetDll"
    }

    & $addGate 'standard_apo_note' '标准 APO 加载条件' 'warn' 'Windows 11 第三方 APO 正式加载需要驱动包 INF 与受信任/微软签名；本脚本仅提供手工 COM+FX 注册与回滚，不保证 audiodg 加载成功，也不修改音频服务/默认设备。'
    & $addGate 'audio_service' '音频服务' 'warn' '脚本不会自动重启音频服务；写入 FX 关联后需由用户在审批范围内手动重启服务或重新枚举端点。'

    $gatesArray = @($gates)
    $blockers = @($gatesArray | Where-Object { $_.status -eq 'blocker' })
    $plan = @(
        [ordered]@{ step = '1-backup'; description = '在 journal 目录写入变更日志与完整备份（端点 Properties/FxProperties、CLSID、目标文件状态）'; target = $StateDir }
        [ordered]@{ step = '2-copy-dll'; description = '复制 DLL 到安装目录并校验 SHA-256'; target = $targetDll }
        [ordered]@{ step = '3-register-com'; description = '尝试 regsvr32 /s；失败则写入标准 InprocServer32 COM 注册表项'; target = "HKLM\$clsidPath" }
        [ordered]@{ step = '4-write-fx'; description = "写入端点 FX 关联 $($slot.value_name) = $script:AL_CLSID_BRACED（不改写其他值）"; target = "HKLM\$($endpointInfo.fx_registry_path)" }
        [ordered]@{ step = '5-verify'; description = '读回验证 DLL、CLSID/InprocServer32 与 FX 值；任何失败按已执行步骤逆序回滚并读回验证'; target = $endpointInfo.full_id }
    )

    # ------------------------------------------------------------------
    # 只读预演或阻断报告
    # ------------------------------------------------------------------
    if (-not $effectiveApply) {
        $dryRunReport = [ordered]@{
            schema_version   = 1
            kind             = 'audiolens-apo-install-dryrun'
            generated_at_utc = (Get-Date).ToUniversalTime().ToString('o')
            mode             = 'dry-run'
            read_only        = $true
            apply_requested  = [bool]$Apply
            effective_apply  = $false
            what_if          = $whatIf
            parameters       = [ordered]@{
                endpoint_id = $EndpointId
                dll_path    = $DllPath
                fx_slot     = $slot.label
                accept_vendor_fx_coexist = [bool]$AcceptVendorFxCoexist
                install_dir = $InstallDir
                state_dir   = $StateDir
            }
            environment      = $environment
            dll              = $dll
            clsid            = $clsidReport
            endpoint         = $endpoint
            gates            = $gatesArray
            plan             = $plan
            summary          = [ordered]@{
                blockers = $blockers.Count
                warnings = @($gatesArray | Where-Object { $_.status -eq 'warn' }).Count
                passed   = @($gatesArray | Where-Object { $_.status -eq 'pass' }).Count
            }
            blockers         = @($blockers | ForEach-Object { "$($_.id): $($_.detail)" })
            system_changes_made = 0
            note             = 'DRY-RUN：未复制文件、未注册 COM、未写注册表、未改端点属性、未重启音频服务。'
        }
        $dryRunPath = Join-Path $OutputDir 'install-dryrun.json'
        Write-JsonFile -Path $dryRunPath -Object $dryRunReport
        Write-Al "已写出预演报告：$dryRunPath" -Level 'OK'
        Write-Al '计划步骤（仅预演，不执行）' -Level 'HEAD'
        foreach ($item in $plan) { Write-Al ("{0}: {1} -> {2}" -f $item.step, $item.description, $item.target) -Level 'INFO' }
        if ($blockers.Count -gt 0) {
            Write-Al ("预演结论：存在 {0} 个阻断项，正式安装会被拦截；未修改任何系统状态。退出码 2。" -f $blockers.Count) -Level 'BLOCK'
            exit 2
        }
        Write-Al '预演结论：闸门通过，可由用户审核授权后人工执行 -Apply -ConfirmInstall。未修改任何系统状态。退出码 0。' -Level 'OK'
        exit 0
    }

    if ($blockers.Count -gt 0) {
        $blockedReport = [ordered]@{
            schema_version = 1
            kind = 'audiolens-apo-install-blocked'
            generated_at_utc = (Get-Date).ToUniversalTime().ToString('o')
            mode = 'apply-refused'
            gates = $gatesArray
            blockers = @($blockers | ForEach-Object { "$($_.id): $($_.detail)" })
            system_changes_made = 0
        }
        Write-JsonFile -Path (Join-Path $OutputDir 'install-blocked.json') -Object $blockedReport
        Write-Al '前置闸门未通过：拒绝安装，未修改任何系统状态。退出码 2。' -Level 'BLOCK'
        exit 2
    }

    # ------------------------------------------------------------------
    # 正式写入路径（仅 -Apply -ConfirmInstall 且闸门全部通过）
    # ------------------------------------------------------------------
    Write-Al '开始正式安装（写入系统）' -Level 'HEAD'
    if (-not $PSCmdlet.ShouldProcess($endpointInfo.full_id, '安装 AudioLens APO（复制 DLL、注册 COM、写端点 FX 关联）')) {
        Write-Al 'ShouldProcess 拒绝执行；未修改系统。退出码 2。' -Level 'WARN'
        exit 2
    }

    # 正式写入路径：由 apo-install-write.ps1 的 Invoke-ApoInstallWrite 执行（含备份、复制、COM、FX、回滚）。
    $context = [ordered]@{
        stamp = $stamp; StateDir = $StateDir; InstallDir = $InstallDir; targetDll = $targetDll; DllPath = $DllPath
        slot = $slot; endpointInfo = $endpointInfo; endpoint = $endpoint; clsidReport = $clsidReport
        beforeFxRecord = $beforeFxRecord; afterFxRecord = $afterFxRecord; dll = $dll; targetFileExists = $targetFileExists
        AcceptVendorFxCoexist = [bool]$AcceptVendorFxCoexist; clsidPath = $clsidPath; inprocPath = $inprocPath
    }
    Invoke-ApoInstallWrite -Context $context | Out-Null
    exit $script:AL_INSTALL_EXIT
} catch {
    Write-Al ("安装脚本未预期异常：{0}" -f $_.Exception.Message) -Level 'BLOCK'
    Write-Al ($_.ScriptStackTrace) -Level 'INFO'
    exit 1
}
