#requires -Version 5.1
<#
.SYNOPSIS
    AudioLens APO 安装前只读核查（不修改任何系统状态）。

.DESCRIPTION
    检查管理员权限、Windows 版本、音频服务/audiodg、DLL 签名与导出、CLSID 占用、
    签名策略、目标端点（完整 ID、名称、MixFormat、现有 FX 属性）与事件日志可读性。
    所有端点 Properties / FxProperties 值完整备份到带时间戳的 JSON；
    主报告与备份写入 -OutputDir（默认 artifacts\apo-install-preflight\<时间戳>\）。

    退出码：0=无阻断项；2=存在阻断项（仍为只读完成）；1=脚本异常。
#>
[CmdletBinding()]
param(
    [string]$OutputDir,
    [string]$DllPath,
    [string]$EndpointId
)

$ErrorActionPreference = 'Stop'
try { [Console]::OutputEncoding = [System.Text.Encoding]::UTF8 } catch { }

. (Join-Path $PSScriptRoot 'apo-common.ps1')

try {
    $repoRoot = Get-AudioLensRepoRoot
    $stamp = New-AudioLensStamp
    $currentLocation = (Get-Location).ProviderPath
    if ([string]::IsNullOrWhiteSpace($OutputDir)) {
        $OutputDir = Join-Path $repoRoot "artifacts\apo-install-preflight\$stamp"
    } elseif (-not [System.IO.Path]::IsPathRooted($OutputDir)) {
        $OutputDir = [System.IO.Path]::GetFullPath((Join-Path $currentLocation $OutputDir))
    }
    if (-not (Test-Path -LiteralPath $OutputDir)) {
        New-Item -ItemType Directory -Path $OutputDir -Force | Out-Null
    }
    if ([string]::IsNullOrWhiteSpace($DllPath)) {
        $DllPath = Join-Path $repoRoot 'native\target\debug\audiolens_apo.dll'
    } elseif (-not [System.IO.Path]::IsPathRooted($DllPath)) {
        $DllPath = [System.IO.Path]::GetFullPath((Join-Path $currentLocation $DllPath))
    }

    $checks = New-Object System.Collections.ArrayList
    $addCheck = {
        param([string]$Id, [string]$Title, [string]$Status, [string]$Detail, $Evidence = $null)
        $item = [ordered]@{ id = $Id; title = $Title; status = $Status; detail = $Detail; evidence = $Evidence }
        [void]$checks.Add($item)
        $level = 'INFO'
        if ($Status -eq 'pass') { $level = 'OK' }
        elseif ($Status -eq 'warn') { $level = 'WARN' }
        elseif ($Status -eq 'blocker') { $level = 'BLOCK' }
        Write-Al "$Title：$Detail" -Level $level
    }

    Write-Al "AudioLens APO 安装前只读核查（$stamp）" -Level 'HEAD'
    Write-Al "脚本目录：$PSScriptRoot" -Level 'INFO'
    Write-Al "输出目录：$OutputDir" -Level 'INFO'

    # ---------------- 环境 ----------------
    Write-Al '运行环境与权限' -Level 'HEAD'
    $environment = Get-EnvironmentSnapshot
    Write-Al ("主机 {0} · 用户 {1} · PowerShell {2} · {3} (Build {4})" -f $environment.computer_name, $environment.user, $environment.powershell_version, $environment.os_caption, $environment.os_build) -Level 'INFO'

    if ($environment.is_administrator) {
        & $addCheck 'admin' '管理员权限' 'pass' '当前进程已提升为管理员；-Apply 路径具备写入前提。' $environment.is_administrator
    } else {
        & $addCheck 'admin' '管理员权限' 'blocker' '当前进程不是管理员：只读核查可完成，但正式安装/卸载（-Apply）会被拦截，请由用户审核后以管理员身份手动执行。' $environment.is_administrator
    }

    if ($null -ne $environment.os_build -and $environment.os_build -ge 19041) {
        & $addCheck 'windows_version' 'Windows 版本' 'pass' ("Windows Build {0}（{1}），满足 Windows 10 2004+ / Windows 11 检查前提。" -f $environment.os_build, $environment.os_caption) $environment.os_version
    } else {
        & $addCheck 'windows_version' 'Windows 版本' 'blocker' ("Windows Build {0} 低于 19041，APO 安装与 FX 属性行为未在本工具支持范围内。" -f $environment.os_build) $environment.os_version
    }

    # ---------------- 音频服务 ----------------
    Write-Al '音频服务与 audiodg' -Level 'HEAD'
    $audioInfo = Get-AudioServiceInfo
    if ($audioInfo.audiodg_running) {
        $pids = @($audioInfo.audiodg | ForEach-Object { $_.id }) -join ','
        & $addCheck 'audiodg' 'audiodg 进程' 'pass' "audiodg 正在运行（PID $pids）。" $audioInfo.audiodg
    } else {
        & $addCheck 'audiodg' 'audiodg 进程' 'warn' '未发现 audiodg 进程；无活动音频流时可能尚未启动。' $audioInfo.audiodg
    }
    $serviceDetail = @($audioInfo.services | ForEach-Object { "$($_.name)=$($_.status)/$($_.start_type)" }) -join '；'
    $allRunning = (@($audioInfo.services | Where-Object { $_.status -ne 'Running' }).Count -eq 0)
    if ($allRunning) {
        & $addCheck 'audio_services' '音频服务' 'pass' $serviceDetail $audioInfo.services
    } else {
        & $addCheck 'audio_services' '音频服务' 'warn' "部分音频服务未运行：$serviceDetail" $audioInfo.services
    }

    # ---------------- 签名策略 ----------------
    Write-Al '代码签名与系统策略' -Level 'HEAD'
    $policy = Get-SigningPolicyInfo
    if ($policy.test_signing_detected -or $policy.no_integrity_detected) {
        & $addCheck 'signing_policy' '系统签名策略' 'warn' ("检测到启动选项包含 TESTSIGNING/NOINTEGRITYCHECKS：SystemStartOptions='{0}'。本脚本不依赖、不修改、不关闭任何签名检查。" -f $policy.system_start_options) $policy
    } else {
        & $addCheck 'signing_policy' '系统签名策略' 'pass' ("未检测到测试签名/关闭完整性检查启动选项；SystemStartOptions='{0}'。" -f $policy.system_start_options.Trim()) $policy
    }
    $ciText = @($policy.code_integrity_policy.Keys | ForEach-Object { "$_=$($policy.code_integrity_policy[$_])" }) -join '；'
    Write-Al "代码完整性策略：$ciText；SecureBoot=$($policy.secure_boot)；DeviceGuard VBS=$($policy.device_guard.VirtualizationBasedSecurityStatus)" -Level 'INFO'

    # ---------------- DLL ----------------
    Write-Al '目标 DLL 静态检查' -Level 'HEAD'
    Write-Al "DLL 路径：$DllPath" -Level 'INFO'
    $dll = Get-DllSigningReport -Path $DllPath
    if (-not $dll.exists) {
        & $addCheck 'dll_file' 'DLL 文件' 'blocker' "未找到 DLL：$DllPath。请先在隔离环境构建 native/apo（cargo build -p audiolens-apo --offline）。" $null
    } else {
        & $addCheck 'dll_file' 'DLL 文件' 'pass' ("存在：{0} 字节，SHA-256={1}" -f $dll.length, $dll.sha256) $dll.sha256
        $pe = $dll.pe
        if ($null -ne $pe -and $pe.parsed -and $pe.is_dll -and $pe.missing_required.Count -eq 0) {
            & $addCheck 'dll_exports' 'DLL 导出与架构' 'pass' ("PE 解析成功，machine={0}，必需导出齐全：{1}" -f $pe.machine, ($pe.exports -join ', ')) $pe.exports
        } else {
            $errText = '未知原因'
            if ($null -ne $pe -and $pe.error) { $errText = $pe.error }
            $missingText = ''
            if ($null -ne $pe -and $pe.missing_required.Count -gt 0) { $missingText = '；缺少导出：' + ($pe.missing_required -join ', ') }
            & $addCheck 'dll_exports' 'DLL 导出与架构' 'blocker' ("DLL 静态解析未通过：{0}{1}" -f $errText, $missingText) $pe
        }
    }
    if ($dll.is_trusted -and $dll.signature_status -eq 'Valid') {
        & $addCheck 'dll_signature' 'DLL 数字签名' 'pass' ("Authenticode 签名有效且受当前系统信任；签名者：{0}（指纹 {1}）" -f $dll.signer_subject, $dll.signer_thumbprint) $dll.signer_thumbprint
    } else {
        $sigDetail = "DLL 签名状态=$($dll.signature_status)。"
        if ($dll.signature_status -eq 'NotSigned' -or -not $dll.exists) {
            $sigDetail += 'DLL 未签名：Windows 音频引擎（audiodg）通常不会加载未签名 APO；本脚本不关闭签名检查、不启用测试签名，安装默认中止。需要先由用户提供受信任代码签名的 DLL（正式分发还需满足 Windows 驱动包/APO 签名要求）。'
        } else {
            $sigDetail += " 签名不受信任或校验失败：$($dll.signature_message)。本脚本不会绕过签名检查，安装默认中止。"
        }
        & $addCheck 'dll_signature' 'DLL 数字签名' 'blocker' $sigDetail $dll.signature_status
    }

    # ---------------- CLSID ----------------
    Write-Al '目标 CLSID 占用检查' -Level 'HEAD'
    $clsid = Get-ClsidRegistrationReport -ClsidBraced $script:AL_CLSID_BRACED
    if ($clsid.occupied) {
        $where = @($clsid.entries | ForEach-Object { $_.key }) -join '；'
        & $addCheck 'clsid' 'CLSID 占用' 'blocker' ("目标 CLSID {0} 已被占用：{1}。本脚本不覆盖既有 COM 注册，请先人工确认并清理或改用隔离环境。" -f $script:AL_CLSID_BRACED, $where) $clsid.entries
    } else {
        & $addCheck 'clsid' 'CLSID 占用' 'pass' ("目标 CLSID {0} 在 HKLM/HKCU Classes 中均未注册。" -f $script:AL_CLSID_BRACED) $script:AL_CLSID_BRACED
    }

    # ---------------- 端点 ----------------
    Write-Al '音频端点与现有 FX 关联（只读）' -Level 'HEAD'
    $inventory = @(Get-AudioEndpointInventory -IncludeRawValues)
    $activeRender = @($inventory | Where-Object { $_.is_active -and $_.flow -eq 'Render' })
    Write-Al ("共枚举 {0} 个端点（Render {1}，Capture {2}）；活动输出 {3} 个。" -f $inventory.Count, (@($inventory | Where-Object { $_.flow -eq 'Render' }).Count), (@($inventory | Where-Object { $_.flow -eq 'Capture' }).Count), $activeRender.Count) -Level 'INFO'

    $targetEndpoint = $null
    if (-not [string]::IsNullOrWhiteSpace($EndpointId)) {
        $endpointInfo = Get-EndpointIdInfo -EndpointId $EndpointId
        if ($null -eq $endpointInfo) {
            & $addCheck 'endpoint_id' '端点 ID 格式' 'blocker' "无法解析 -EndpointId '$EndpointId'。需要完整端点 ID，例如 {0.0.0.00000000}.{eebb7aef-7fff-4613-af65-20cae2fb928c}。" $EndpointId
        } else {
            & $addCheck 'endpoint_id' '端点 ID 格式' 'pass' "已解析：$($endpointInfo.full_id)（$($endpointInfo.flow)）。" $endpointInfo.full_id
            foreach ($candidate in $inventory) {
                if ($candidate.full_id -ieq $endpointInfo.full_id) { $targetEndpoint = $candidate; break }
            }
            if ($null -eq $targetEndpoint) {
                & $addCheck 'endpoint_exists' '目标端点' 'blocker' "注册表 MMDevices 中未找到端点 $($endpointInfo.full_id)。" $endpointInfo.full_id
            } elseif (-not $targetEndpoint.is_active -or $targetEndpoint.flow -ne 'Render') {
                & $addCheck 'endpoint_state' '目标端点状态' 'blocker' ("端点 {0}（{1}）状态={2}，flow={3}；仅支持活动 Render 端点。" -f $targetEndpoint.full_id, $targetEndpoint.name, $targetEndpoint.state_name, $targetEndpoint.flow) $targetEndpoint.state_name
            } else {
                $fmt = $targetEndpoint.mix_format
                $fmtText = '未知格式'
                if ($null -ne $fmt) {
                    $fmtText = ("{0}ch/{1}Hz/{2}bit ({3})" -f $fmt.channels, $fmt.sample_rate, $fmt.bits_per_sample, $fmt.format_tag_name)
                }
                & $addCheck 'endpoint_state' '目标端点状态' 'pass' ("{0} · {1} · {2} · MixFormat={3} · PnP存在={4}" -f $targetEndpoint.full_id, $targetEndpoint.name, $targetEndpoint.device_desc, $fmtText, $targetEndpoint.pnp_present) $targetEndpoint.mix_format
                $slots = $targetEndpoint.fx_summary.target_slots
                $slotText = "StreamEffect={0}; ModeEffect={1}; EndpointEffect={2}" -f $slots.StreamEffect, $slots.ModeEffect, $slots.EndpointEffect
                if ($null -ne $slots.StreamEffect -or $null -ne $slots.ModeEffect -or $null -ne $slots.EndpointEffect) {
                    & $addCheck 'fx_target_slots' '目标 FX 槽' 'blocker' ("端点已有 FX CLSID 关联：$slotText。写入会覆盖厂商/既有 APO，违反红线；本脚本不覆盖。" ) $slots
                } else {
                    & $addCheck 'fx_target_slots' '目标 FX 槽' 'pass' "目标槽位（PKEY_FX_StreamEffectClsid / ModeEffectClsid / EndpointEffectClsid）为空；现有值不涉及覆盖。" $slots
                }
                if ($targetEndpoint.fx_summary.has_any_vendor_fx) {
                    $vendorText = @($targetEndpoint.fx_summary.occupied_vendor_fx | ForEach-Object { "$($_.name)=$($_.clsids -join ';')" }) -join ' | '
                    & $addCheck 'fx_vendor_coexist' '厂商 FX 共存' 'blocker' ("端点存在其他厂商 FX 关联（CompositeFX/Offload/其他槽），本脚本不会改写这些值，但共存效果未实机验证：$vendorText。默认阻断；需人工评审后显式传 -AcceptVendorFxCoexist 才能继续。" ) $targetEndpoint.fx_summary.occupied_vendor_fx
                } else {
                    & $addCheck 'fx_vendor_coexist' '厂商 FX 共存' 'pass' '未发现其他厂商 FX CLSID 关联。' $null
                }
            }
        }
    } else {
        Write-Al '未指定 -EndpointId：跳过单端点深度判定；以下为活动 Render 端点（安装预演时请传入完整端点 ID）：' -Level 'INFO'
        foreach ($ep in $activeRender) {
            $fmt = $ep.mix_format
            $fmtText = '未知'
            if ($null -ne $fmt) { $fmtText = ("{0}ch/{1}Hz/{2}bit" -f $fmt.channels, $fmt.sample_rate, $fmt.bits_per_sample) }
            $vendorCount = @($ep.fx_summary.occupied_vendor_fx).Count
            Write-Al ("  {0} | {1} | {2} | {3} | 厂商FX槽数={4}" -f $ep.full_id, $ep.name, $ep.device_desc, $fmtText, $vendorCount) -Level 'INFO'
        }
    }

    & $addCheck 'standard_apo_note' '标准 APO 加载条件' 'warn' 'Windows 11 上第三方 APO 的正式加载依赖驱动包（INF）+ 受信任/微软签名，并通过系统音频服务纳入端点 FX；本仓库未提供驱动包与微软签名，本工具只实现可审计的手工 COM+FX 注册与回滚，不保证 audiodg 实际加载，也不关闭签名检查。' $null

    # ---------------- 事件日志 ----------------
    Write-Al '事件日志可读性' -Level 'HEAD'
    $eventLog = Get-EventLogReadability
    if ($eventLog.readable) {
        & $addCheck 'event_log' 'System 事件日志' 'pass' "可读取；最新事件时间 $($eventLog.latest_time)。" $eventLog.latest_time
    } else {
        & $addCheck 'event_log' 'System 事件日志' 'warn' "无法读取 System 日志：$($eventLog.error)" $null
    }

    # ---------------- 只读备份导出 ----------------
    Write-Al '导出端点属性与 FX 完整备份（只读）' -Level 'HEAD'
    $backupPath = Join-Path $OutputDir "fx-backup-$stamp.json"
    $backupEndpoints = @()
    foreach ($ep in $inventory) {
        $fxKeyPath = "$($script:AL_MMDEVICES_AUDIO)\$($ep.flow)\$($ep.guid_key)\FxProperties"
        $tree = Get-RegistryTreeSnapshot -KeyPath $fxKeyPath
        $backupEndpoints += [ordered]@{
            flow              = $ep.flow
            full_id           = $ep.full_id
            guid_key          = $ep.guid_key
            name              = $ep.name
            device_desc       = $ep.device_desc
            state             = $ep.state
            state_name        = $ep.state_name
            is_active         = $ep.is_active
            pnp_present       = $ep.pnp_present
            mix_format        = $ep.mix_format
            fx_registry_path  = $ep.fx_registry_path
            properties_records = @($ep.properties_records)
            fx_exists         = $tree.exists
            fx_records        = @($tree.values)
            fx_subkeys        = @($tree.subkeys)
        }
    }
    $backup = [ordered]@{
        schema_version   = 1
        kind             = 'audiolens-apo-preflight-fx-backup'
        generated_at_utc = (Get-Date).ToUniversalTime().ToString('o')
        host             = $environment.computer_name
        read_only        = $true
        note             = '只读导出的端点 Properties / FxProperties（含一级子键）；不含凭据。二进制值按十进制字节数组记录。'
        endpoints        = $backupEndpoints
    }
    Write-JsonFile -Path $backupPath -Object $backup
    Write-Al "已写出完整备份：$backupPath" -Level 'OK'

    # ---------------- 主报告 ----------------
    $blockers = @($checks | Where-Object { $_.status -eq 'blocker' })
    $warnings = @($checks | Where-Object { $_.status -eq 'warn' })
    $passed = @($checks | Where-Object { $_.status -eq 'pass' })
    $report = [ordered]@{
        schema_version     = 1
        kind               = 'audiolens-apo-preflight'
        generated_at_utc   = (Get-Date).ToUniversalTime().ToString('o')
        read_only          = $true
        host               = $environment.computer_name
        environment        = $environment
        dll_path           = $DllPath
        dll                = $dll
        clsid              = $clsid
        signing_policy     = $policy
        audio              = $audioInfo
        event_log          = $eventLog
        endpoint_id_checked = $EndpointId
        target_endpoint    = $targetEndpoint
        endpoints          = @($inventory | ForEach-Object {
            [ordered]@{
                flow        = $_.flow
                full_id     = $_.full_id
                guid_key    = $_.guid_key
                name        = $_.name
                device_desc = $_.device_desc
                state       = $_.state
                state_name  = $_.state_name
                is_active   = $_.is_active
                pnp_present = $_.pnp_present
                mix_format  = $_.mix_format
                fx_registry_path = $_.fx_registry_path
                fx_summary  = $_.fx_summary
            }
        })
        checks             = @($checks)
        summary            = [ordered]@{
            pass    = $passed.Count
            warn    = $warnings.Count
            blocker = $blockers.Count
        }
        blockers           = @($blockers | ForEach-Object { "$($_.id): $($_.detail)" })
        backup_file        = $backupPath
        preflight_script   = 'scripts/windows/apo-preflight.ps1'
    }
    $reportPath = Join-Path $OutputDir 'preflight.json'
    Write-JsonFile -Path $reportPath -Object $report
    Write-Al "已写出核查报告：$reportPath" -Level 'OK'

    Write-Al '核查摘要' -Level 'HEAD'
    Write-Al ("通过 {0} 项 · 警告 {1} 项 · 阻断 {2} 项" -f $passed.Count, $warnings.Count, $blockers.Count) -Level 'INFO'
    foreach ($item in $blockers) {
        Write-Al ("阻断 [{0}] {1}：{2}" -f $item.id, $item.title, $item.detail) -Level 'BLOCK'
    }
    if ($blockers.Count -gt 0) {
        Write-Al '结论：存在阻断项，正式安装不应执行。本轮只读，未修改任何系统状态。退出码 2。' -Level 'BLOCK'
        exit 2
    }
    Write-Al '结论：未发现阻断项；可进入 apo-install.ps1 -DryRun 预演或由用户审核授权后人工执行 -Apply。本轮只读，未修改任何系统状态。退出码 0。' -Level 'OK'
    exit 0
} catch {
    Write-Al ("预演核查异常：{0}" -f $_.Exception.Message) -Level 'BLOCK'
    Write-Al ($_.ScriptStackTrace) -Level 'INFO'
    exit 1
}
