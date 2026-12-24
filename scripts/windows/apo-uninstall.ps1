#requires -Version 5.1
<#
.SYNOPSIS
    AudioLens APO 卸载/回滚脚本：默认只预演（-DryRun）；按 journal 只撤销本次拥有且用户未再修改的项。

.DESCRIPTION
    读取 apo-install.ps1 生成的 journal，对比安装前备份值、安装后应读回值与当前系统值：
      - 当前值仍等于安装后值：恢复安装前原值（原值不存在则删除本次新增值），并读回验证；
      - 当前值已等于安装前值：无需操作；
      - 当前值被用户/系统再次修改：默认不覆盖，记为冲突并报告（退出码 3）。
    COM 仅删除仍指向本工具安装 DLL 的 CLSID/InprocServer32 键；文件仅在 SHA-256 与
    本次复制记录一致时删除。不修改其他厂商 APO、默认播放/通信设备，不重启音频服务。

    只有显式 -Apply -ConfirmUninstall 才写入；退出码：0=预演无冲突或卸载完成；
    2=参数/ journal 无效；3=存在冲突或部分项未处理（未覆盖冲突项）；4=写入/读回失败需人工恢复；1=脚本异常。
#>
[CmdletBinding(SupportsShouldProcess = $true)]
param(
    [switch]$DryRun,
    [switch]$Apply,
    [switch]$ConfirmUninstall,
    [string]$JournalPath,
    [string]$StateDir,
    [string]$OutputDir
)

$ErrorActionPreference = 'Stop'
try { [Console]::OutputEncoding = [System.Text.Encoding]::UTF8 } catch { }

. (Join-Path $PSScriptRoot 'apo-common.ps1')

try {
    $repoRoot = Get-AudioLensRepoRoot
    $stamp = New-AudioLensStamp
    $location = (Get-Location).ProviderPath
    $whatIf = [bool]$WhatIfPreference
    # 已捕获 -WhatIf 意图；关闭偏好以免只读查询与项目内报告写入被 WhatIf 模拟。
    $WhatIfPreference = $false
    $effectiveApply = ([bool]$Apply) -and (-not [bool]$DryRun) -and (-not $whatIf)
    if ([string]::IsNullOrWhiteSpace($StateDir)) {
        $StateDir = Join-Path $repoRoot 'artifacts\apo-install-journal'
    } elseif (-not [System.IO.Path]::IsPathRooted($StateDir)) {
        $StateDir = [System.IO.Path]::GetFullPath((Join-Path $location $StateDir))
    }
    if ([string]::IsNullOrWhiteSpace($OutputDir)) {
        $OutputDir = Join-Path $repoRoot "artifacts\apo-install-preflight\$stamp"
    } elseif (-not [System.IO.Path]::IsPathRooted($OutputDir)) {
        $OutputDir = [System.IO.Path]::GetFullPath((Join-Path $location $OutputDir))
    }

    $blockers = @()
    $report = [ordered]@{
        schema_version   = 1
        kind             = 'audiolens-apo-uninstall'
        generated_at_utc = (Get-Date).ToUniversalTime().ToString('o')
        mode             = $(if ($effectiveApply) { 'apply' } else { 'dry-run' })
        read_only        = (-not $effectiveApply)
        what_if          = $whatIf
        is_administrator = [bool](Test-IsAdministrator)
        journal_path     = $null
        journal_id       = $null
        journal_status   = $null
        decisions        = [ordered]@{ fx = @(); com = $null; file = $null }
        conflicts        = @()
        executed         = @()
        verification     = @()
        manual_recovery  = @()
        system_changes_made = 0
    }

    Write-Al ("AudioLens APO 卸载/回滚脚本 · 模式={0}" -f $(if ($effectiveApply) { 'APPLY（人工授权写入）' } else { 'DRY-RUN（只读预演）' })) -Level 'HEAD'
    if ($whatIf) { Write-Al '检测到 -WhatIf：强制按只读预演处理。' -Level 'WARN' }

    if ([bool]$Apply -and [bool]$DryRun) {
        $blockers += '用法：-Apply 与 -DryRun 不能同时使用。'
    }
    if ($effectiveApply -and -not [bool]$ConfirmUninstall) {
        $blockers += '用法：-Apply 必须同时显式传入 -ConfirmUninstall。'
    }
    if ($effectiveApply -and -not (Test-IsAdministrator)) {
        $blockers += '需要管理员权限：正式卸载/回滚（-Apply）会写入 HKLM 注册表与安装目录。'
    }

    # ---------------- 定位并校验 journal ----------------
    $resolvedJournal = $null
    if (-not [string]::IsNullOrWhiteSpace($JournalPath)) {
        if (-not [System.IO.Path]::IsPathRooted($JournalPath)) {
            $JournalPath = [System.IO.Path]::GetFullPath((Join-Path $location $JournalPath))
        }
        if (Test-Path -LiteralPath $JournalPath -PathType Container) {
            $JournalPath = Join-Path $JournalPath 'journal.json'
        }
        if (Test-Path -LiteralPath $JournalPath -PathType Leaf) { $resolvedJournal = $JournalPath }
        else { $blockers += "未找到 journal 文件：$JournalPath" }
    } elseif (Test-Path -LiteralPath $StateDir -PathType Container) {
        $candidates = @(Get-ChildItem -LiteralPath $StateDir -Recurse -Filter 'journal.json' -File -ErrorAction SilentlyContinue | Sort-Object LastWriteTime -Descending)
        foreach ($candidate in $candidates) {
            try {
                $candidateJournal = Read-JsonFile -Path $candidate.FullName
                if ($candidateJournal.ownership.owned_by -eq 'audiolens-apo-install' -and ($candidateJournal.status -eq 'completed' -or $candidateJournal.status -eq 'failed_rollback_incomplete')) {
                    $resolvedJournal = $candidate.FullName
                    break
                }
            } catch { continue }
        }
        if ($null -eq $resolvedJournal) { $blockers += "在 $StateDir 下未找到状态为 completed 的 AudioLens APO journal；请用 -JournalPath 指定。" }
    } else {
        $blockers += "不存在 journal 目录：$StateDir；尚无成功安装记录可卸载。"
    }

    $journal = $null
    if ($blockers.Count -eq 0 -and $null -ne $resolvedJournal) {
        try {
            $journal = Read-JsonFile -Path $resolvedJournal
        } catch {
            $blockers += "无法解析 journal JSON：$($_.Exception.Message)"
        }
    }
    if ($null -ne $journal) {
        $report.journal_path = $resolvedJournal
        $report.journal_id = $journal.journal_id
        $report.journal_status = $journal.status
        if ($null -eq $journal.ownership -or [string]$journal.ownership.owned_by -ne 'audiolens-apo-install') {
            $blockers += 'journal ownership.owned_by 不是 audiolens-apo-install，拒绝处理。'
        }
        if ([string]$journal.status -eq 'in_progress') {
            $blockers += 'journal 状态为 in_progress（安装未正常完成），必须先人工核查系统状态，不自动回滚。'
        }
        if ([string]$journal.scope.clsid -ine $script:AL_CLSID_BRACED) {
            $blockers += "journal 的 CLSID 与本工具不一致（$($journal.scope.clsid)），拒绝处理。"
        }
        if ($null -eq $journal.scope.fx_writes -or @($journal.scope.fx_writes).Count -eq 0) {
            $blockers += 'journal 缺少 scope.fx_writes 记录，无法判定拥有关系。'
        } else {
            foreach ($write in @($journal.scope.fx_writes)) {
                if ($null -eq $write -or [string]$write.name -notmatch '^\{d04e05a6-594b-4fb6-a80d-01af5eed7d1d\},\d+$') {
                    $blockers += "journal 的 fx_writes 名称不在 PKEY_FX_* 允许范围：$($write.name)"
                }
            }
        }
        $fxPathRaw = [string]$journal.scope.endpoint_fx_registry_path
        if ($fxPathRaw -notmatch '^HKLM\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\MMDevices\\Audio\\(Render|Capture)\\\{[0-9a-fA-F-]{36}\}\\FxProperties$') {
            $blockers += "journal 的端点 FxProperties 路径不在允许范围：$fxPathRaw"
        }
    }
    if ($blockers.Count -gt 0) {
        Write-Al '卸载前置校验失败（未修改任何系统状态）：' -Level 'BLOCK'
        foreach ($item in $blockers) { Write-Al $item -Level 'BLOCK' }
        $report.conflicts = @($blockers)
        $reportPath = Join-Path $OutputDir 'uninstall-dryrun.json'
        if ($effectiveApply) { $reportPath = Join-Path $OutputDir 'uninstall-blocked.json' }
        Write-JsonFile -Path $reportPath -Object $report
        Write-Al "已写出报告：$reportPath。退出码 2。" -Level 'BLOCK'
        exit 2
    }

    $fxSubPath = $fxPathRaw.Substring(5)
    $fxWrites = @($journal.scope.fx_writes)
    $clsidSubPath = "SOFTWARE\Classes\CLSID\$script:AL_CLSID_BRACED"
    $inprocSubPath = "$clsidSubPath\InprocServer32"
    $targetDll = [string]$journal.scope.copied_file.path
    $recordedDllHash = [string]$journal.scope.copied_file.sha256
    $copiedByUs = [bool]$journal.scope.copied_file.created
    $installDir = [string]$journal.scope.install_dir

    # ---------------- 只读对比当前状态 ----------------
    Write-Al '读取当前系统状态并对比 journal（只读）' -Level 'HEAD'
    $currentFxRecords = $null
    if (Test-LocalMachineKeyExists -KeyPath $fxSubPath) {
        $currentFxRecords = @(Get-RegistryValueRecords -KeyPath $fxSubPath)
    }
    $fxPlan = @(Get-FxRestorePlan -FxWrites $fxWrites -CurrentRecords $currentFxRecords)
    foreach ($item in $fxPlan) {
        $level = 'OK'
        if ($item.action -eq 'conflict') { $level = 'BLOCK' }
        elseif ($item.action -eq 'nochange' -or $item.action -eq 'skip') { $level = 'INFO' }
        else { $level = 'WARN' }
        Write-Al ("FX {0}: action={1}（{2}） 当前={3} 原值={4}" -f $item.name, $item.action, $item.reason, (Format-ValueRecord $item.current), (Format-ValueRecord $item.before)) -Level $level
    }
    $report.decisions.fx = $fxPlan

    # COM 判定：before 必为空（安装闸门保证），after=指向本次安装 DLL 的 InprocServer32。
    $clsidState = Get-ClsidRegistrationReport -ClsidBraced $script:AL_CLSID_BRACED
    $currentComRecord = $null
    if ($clsidState.occupied) {
        $inprocNow = Get-RegistryValueRecord -KeyPath $inprocSubPath -Name ''
        $inprocData = '(missing)'
        if ($null -ne $inprocNow -and [string]$inprocNow.kind -eq 'string') { $inprocData = [string]$inprocNow.data }
        $currentComRecord = [ordered]@{ kind = 'string'; data = $inprocData }
    }
    $comBeforeOccupied = [bool]$journal.scope.com_before_occupied
    $comDecision = $null
    if ($comBeforeOccupied) {
        $comDecision = [ordered]@{ action = 'conflict'; reason = 'com-was-occupied-before-install'; before = $null; after = $null; current = $currentComRecord }
    } else {
        $afterComRecord = [ordered]@{ kind = 'string'; data = $targetDll }
        $decision = Get-FieldRestoreDecision -Before $null -After $afterComRecord -Current $currentComRecord
        $comDecision = [ordered]@{ action = $decision.action; reason = $decision.reason; before = $null; after = $afterComRecord; current = $currentComRecord }
    }
    $comLevel = 'OK'
    if ($comDecision.action -eq 'conflict') { $comLevel = 'BLOCK' } elseif ($comDecision.action -eq 'nochange') { $comLevel = 'INFO' } else { $comLevel = 'WARN' }
    Write-Al ("COM CLSID {0}: action={1}（{2}） 当前={3}" -f $script:AL_CLSID_BRACED, $comDecision.action, $comDecision.reason, (Format-ValueRecord $comDecision.current)) -Level $comLevel
    $report.decisions.com = $comDecision

    # 文件判定：仅在 copied_file.created=true 时属于本次拥有。
    $fileDecision = $null
    if (-not $copiedByUs) {
        $fileDecision = [ordered]@{ action = 'skip'; reason = 'file-not-created-by-install'; before = $null; after = $null; current = $null; path = $targetDll }
    } else {
        if ([System.IO.Path]::GetFileName($targetDll) -ine 'audiolens_apo.dll') {
            $fileDecision = [ordered]@{ action = 'conflict'; reason = 'unexpected-file-name'; before = $null; after = $null; current = $null; path = $targetDll }
        } elseif (-not [string]::IsNullOrWhiteSpace($installDir) -and -not $targetDll.StartsWith($installDir, [System.StringComparison]::OrdinalIgnoreCase)) {
            $fileDecision = [ordered]@{ action = 'conflict'; reason = 'file-outside-install-dir'; before = $null; after = $null; current = $null; path = $targetDll }
        } else {
            $currentFileRecord = $null
            if (Test-Path -LiteralPath $targetDll -PathType Leaf) {
                $currentHash = $null
                try { $currentHash = (Get-FileHash -LiteralPath $targetDll -Algorithm SHA256 -ErrorAction Stop).Hash.ToLowerInvariant() } catch { $currentHash = $null }
                $currentFileRecord = [ordered]@{ kind = 'file-sha256'; data = $currentHash }
            }
            $afterFileRecord = [ordered]@{ kind = 'file-sha256'; data = $recordedDllHash }
            $decision = Get-FieldRestoreDecision -Before $null -After $afterFileRecord -Current $currentFileRecord
            $fileDecision = [ordered]@{ action = $decision.action; reason = $decision.reason; before = $null; after = $afterFileRecord; current = $currentFileRecord; path = $targetDll }
        }
    }
    $fileLevel = 'OK'
    if ($fileDecision.action -eq 'conflict') { $fileLevel = 'BLOCK' } elseif ($fileDecision.action -eq 'nochange' -or $fileDecision.action -eq 'skip') { $fileLevel = 'INFO' } else { $fileLevel = 'WARN' }
    Write-Al ("文件 {0}: action={1}（{2}） 当前={3}" -f $targetDll, $fileDecision.action, $fileDecision.reason, (Format-ValueRecord $fileDecision.current)) -Level $fileLevel
    $report.decisions.file = $fileDecision

    $conflicts = @()
    foreach ($item in $fxPlan) { if ($item.action -eq 'conflict') { $conflicts += "FX $($item.name): $($item.reason)" } }
    if ($comDecision.action -eq 'conflict') { $conflicts += "COM: $($comDecision.reason)" }
    if ($fileDecision.action -eq 'conflict') { $conflicts += "文件 ${targetDll}: $($fileDecision.reason)" }
    $report.conflicts = @($conflicts)
    $report.manual_recovery = @(
        "1) 冲突项默认不覆盖：请对照 $resolvedJournal 同目录 backup-endpoint-fx.json 与当前值人工确认归属。",
        "2) 若确认本次安装的 FX 值仍存在且未被用户修改，可手动删除/还原：HKLM\$fxSubPath 下对应值名。",
        "3) 若 CLSID 仍指向 $targetDll 且无其他程序使用，可手动删除 HKLM\$clsidSubPath 与 $inprocSubPath。",
        "4) 若 $targetDll 的 SHA-256 仍等于 $recordedDllHash，可手动删除该文件；否则保留并报告。",
        "5) 不覆盖其他厂商 APO、不改默认播放/通信设备；必要时由用户手动重启音频服务并试听确认。"
    )

    if (-not $effectiveApply) {
        $reportPath = Join-Path $OutputDir 'uninstall-dryrun.json'
        Write-JsonFile -Path $reportPath -Object $report
        Write-Al "已写出卸载预演报告：$reportPath。未修改任何系统状态。" -Level 'OK'
        if ($conflicts.Count -gt 0) {
            Write-Al ("预演结论：发现 {0} 个冲突，正式卸载将跳过这些项且不覆盖；退出码 3。" -f $conflicts.Count) -Level 'BLOCK'
            exit 3
        }
        $pending = @($fxPlan | Where-Object { $_.action -eq 'remove' -or $_.action -eq 'restore' }).Count + $(if ($comDecision.action -eq 'remove') { 1 } else { 0 }) + $(if ($fileDecision.action -eq 'remove') { 1 } else { 0 })
        Write-Al ("预演结论：无冲突，待执行撤销/还原项 {0} 个；可由用户审核授权后人工执行 -Apply -ConfirmUninstall。退出码 0。" -f $pending) -Level 'OK'
        exit 0
    }

    # ---------------- 正式撤销 ----------------
    Write-Al '开始正式卸载/回滚（写入系统）' -Level 'HEAD'
    if (-not $PSCmdlet.ShouldProcess($resolvedJournal, '按 journal 还原 FX 属性、注销 COM、删除本工具复制的 DLL')) {
        Write-Al 'ShouldProcess 拒绝执行；未修改系统。退出码 2。' -Level 'WARN'
        exit 2
    }
    $applyErrors = @()
    $executed = @()
    $verification = @()

    foreach ($item in $fxPlan) {
        $name = [string]$item.name
        $stepStart = (Get-Date).ToUniversalTime().ToString('o')
        try {
            if ($item.action -eq 'remove') {
                $now = Get-RegistryValueRecord -KeyPath $fxSubPath -Name $name
                if (-not (Test-ValueRecordEqual $now $item.after)) { throw "写入前复检：$name 已被再次修改，放弃覆盖。" }
                Remove-RegistryValueByName -KeyPath $fxSubPath -Name $name
                $readBack = Get-RegistryValueRecord -KeyPath $fxSubPath -Name $name
                if ($null -ne $readBack) { throw "读回验证失败：$name 仍存在。" }
                $executed += [ordered]@{ item = "fx:$name"; action = 'remove'; status = 'ok'; at_utc = $stepStart }
                $verification += [ordered]@{ item = "fx:$name"; expected = 'absent'; actual = 'absent'; ok = $true }
            } elseif ($item.action -eq 'restore') {
                $now = Get-RegistryValueRecord -KeyPath $fxSubPath -Name $name
                if (-not (Test-ValueRecordEqual $now $item.after)) { throw "写入前复检：$name 已被再次修改，放弃覆盖。" }
                Set-RegistryValueRecord -KeyPath $fxSubPath -Name $name -Record $item.before
                $readBack = Get-RegistryValueRecord -KeyPath $fxSubPath -Name $name
                if (-not (Test-ValueRecordEqual $readBack $item.before)) { throw "读回验证失败：$name 未恢复为原值。" }
                $executed += [ordered]@{ item = "fx:$name"; action = 'restore'; status = 'ok'; at_utc = $stepStart }
                $verification += [ordered]@{ item = "fx:$name"; expected = (Format-ValueRecord $item.before); actual = (Format-ValueRecord $readBack); ok = $true }
            }
        } catch {
            $applyErrors += "fx:$name 失败：$($_.Exception.Message)"
            $verification += [ordered]@{ item = "fx:$name"; expected = $item.action; actual = $_.Exception.Message; ok = $false }
        }
    }

    if ($comDecision.action -eq 'remove') {
        $stepStart = (Get-Date).ToUniversalTime().ToString('o')
        try {
            $inprocNow = Get-RegistryValueRecord -KeyPath $inprocSubPath -Name ''
            if ($null -eq $inprocNow -or ([string]$inprocNow.data -ine $targetDll)) { throw '写入前复检：InprocServer32 不再指向本次安装的 DLL，放弃删除。' }
            $clsidKeyObj = [Microsoft.Win32.Registry]::LocalMachine.OpenSubKey($clsidSubPath, $true)
            if ($null -ne $clsidKeyObj) {
                $clsidKeyObj.DeleteSubKeyTree('InprocServer32', $false)
                $clsidKeyObj.Close()
            }
            [Microsoft.Win32.Registry]::LocalMachine.DeleteSubKeyTree($clsidSubPath, $false)
            $comAfter = Get-ClsidRegistrationReport -ClsidBraced $script:AL_CLSID_BRACED
            if ($comAfter.occupied) { throw '读回验证失败：CLSID 注册仍存在。' }
            $executed += [ordered]@{ item = 'com'; action = 'remove'; status = 'ok'; at_utc = $stepStart }
            $verification += [ordered]@{ item = 'com'; expected = 'unoccupied'; actual = 'unoccupied'; ok = $true }
        } catch {
            $applyErrors += "com 失败：$($_.Exception.Message)"
            $verification += [ordered]@{ item = 'com'; expected = 'remove'; actual = $_.Exception.Message; ok = $false }
        }
    }

    if ($fileDecision.action -eq 'remove') {
        $stepStart = (Get-Date).ToUniversalTime().ToString('o')
        try {
            $hashNow = (Get-FileHash -LiteralPath $targetDll -Algorithm SHA256 -ErrorAction Stop).Hash.ToLowerInvariant()
            if ($hashNow -ne $recordedDllHash) { throw '写入前复检：DLL 哈希已变化，放弃删除。' }
            Remove-Item -LiteralPath $targetDll -Force
            if (-not [string]::IsNullOrWhiteSpace($installDir) -and (Test-Path -LiteralPath $installDir -PathType Container)) {
                $remaining = @(Get-ChildItem -LiteralPath $installDir -Force -ErrorAction SilentlyContinue)
                if ($remaining.Count -eq 0) { Remove-Item -LiteralPath $installDir -Force }
            }
            if (Test-Path -LiteralPath $targetDll -PathType Leaf) { throw '读回验证失败：DLL 仍存在。' }
            $executed += [ordered]@{ item = 'file'; action = 'remove'; status = 'ok'; at_utc = $stepStart }
            $verification += [ordered]@{ item = 'file'; expected = 'absent'; actual = 'absent'; ok = $true }
        } catch {
            $applyErrors += "file 失败：$($_.Exception.Message)"
            $verification += [ordered]@{ item = 'file'; expected = 'remove'; actual = $_.Exception.Message; ok = $false }
        }
    }

    $report.executed = $executed
    $report.verification = $verification
    $report.system_changes_made = $executed.Count
    $report['apply_errors'] = @($applyErrors)
    $resultPath = Join-Path (Split-Path -Parent $resolvedJournal) "uninstall-$stamp.json"
    Write-JsonFile -Path $resultPath -Object $report
    $copyPath = Join-Path $OutputDir "uninstall-result-$stamp.json"
    Write-JsonFile -Path $copyPath -Object $report

    if ($applyErrors.Count -gt 0) {
        Write-Al ("卸载/回滚存在失败项：{0}。报告：{1}。退出码 4。" -f ($applyErrors -join '；'), $resultPath) -Level 'BLOCK'
        foreach ($line in $report.manual_recovery) { Write-Al $line -Level 'INFO' }
        exit 4
    }
    if ($conflicts.Count -gt 0) {
        Write-Al ("卸载完成，但有 {0} 个冲突项未覆盖（已跳过）：{1}。报告：{2}。退出码 3。" -f $conflicts.Count, ($conflicts -join '；'), $resultPath) -Level 'WARN'
        exit 3
    }
    Write-Al "卸载/回滚完成并读回验证一致。报告：$resultPath。退出码 0。" -Level 'OK'
    exit 0
} catch {
    Write-Al ("卸载脚本未预期异常：{0}" -f $_.Exception.Message) -Level 'BLOCK'
    Write-Al ($_.ScriptStackTrace) -Level 'INFO'
    exit 1
}
