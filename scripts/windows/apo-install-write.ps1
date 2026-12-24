#requires -Version 5.1
<#
    AudioLens APO 正式写入路径：仅由 apo-install.ps1 在安全闸门全部通过且用户显式
    -Apply -ConfirmInstall 后调用。负责 journal/备份、复制 DLL、COM 注册、FX 写入、
    读回验证与失败自动回滚；不重启音频服务、不改默认播放/通信设备。
#>
function Invoke-ApoInstallWrite {
    param([Parameter(Mandatory = $true)]$Context)

    $stamp = [string]$Context.stamp
    $StateDir = [string]$Context.StateDir
    $InstallDir = [string]$Context.InstallDir
    $targetDll = [string]$Context.targetDll
    $DllPath = [string]$Context.DllPath
    $slot = $Context.slot
    $endpointInfo = $Context.endpointInfo
    $endpoint = $Context.endpoint
    $clsidReport = $Context.clsidReport
    $beforeFxRecord = $Context.beforeFxRecord
    $afterFxRecord = $Context.afterFxRecord
    $dll = $Context.dll
    $targetFileExists = [bool]$Context.targetFileExists
    $AcceptVendorFxCoexist = [bool]$Context.AcceptVendorFxCoexist
    $clsidPath = [string]$Context.clsidPath
    $inprocPath = [string]$Context.inprocPath
    $script:AL_INSTALL_EXIT = 1

    $journalId = "$stamp-" + ([guid]::NewGuid().ToString('N').Substring(0, 8))
    $journalDir = Join-Path $StateDir $journalId
    if (-not (Test-Path -LiteralPath $journalDir)) { New-Item -ItemType Directory -Path $journalDir -Force | Out-Null }
    $journalPath = Join-Path $journalDir 'journal.json'
    $fxPath = $endpointInfo.fx_registry_path
    $propsPath = $endpointInfo.properties_registry_path
    $nowUtc = (Get-Date).ToUniversalTime().ToString('o')
    $journal = [ordered]@{
        journal_version = 1
        tool            = 'scripts/windows/apo-install.ps1'
        journal_id      = $journalId
        created_at_utc  = $nowUtc
        updated_at_utc  = $nowUtc
        status          = 'in_progress'
        actor           = "$env:USERDOMAIN\$env:USERNAME"
        host            = [string]$env:COMPUTERNAME
        scope           = [ordered]@{
            endpoint_id                       = $endpointInfo.full_id
            endpoint_registry_key             = "HKLM\$($endpointInfo.endpoint_key)"
            endpoint_fx_registry_path         = "HKLM\$fxPath"
            endpoint_properties_registry_path = "HKLM\$propsPath"
            fx_slot                           = [ordered]@{ label = $slot.label; name = $slot.name; value_name = $slot.value_name; pid = $slot.pid }
            fx_writes                         = @(
                [ordered]@{ name = $slot.value_name; before = $beforeFxRecord; after = $afterFxRecord }
            )
            target_dll_path                   = $targetDll
            source_dll_path                   = $DllPath
            source_dll_sha256                 = $dll.sha256
            clsid                             = $script:AL_CLSID_BRACED
            com_key_paths                     = @("HKLM\$clsidPath", "HKLM\$inprocPath")
            com_before_occupied               = $false
            copied_file                       = [ordered]@{ path = $targetDll; sha256 = $dll.sha256; created = (-not $targetFileExists) }
            install_dir                       = $InstallDir
            accept_vendor_fx_coexist          = [bool]$AcceptVendorFxCoexist
        }
        backup          = [ordered]@{
            endpoint_fx_tree         = 'backup-endpoint-fx.json'
            endpoint_properties_tree = 'backup-endpoint-properties.json'
            clsid_registration       = 'backup-clsid.json'
            target_file_state        = 'backup-target-file.json'
        }
        ownership       = [ordered]@{ owned_by = 'audiolens-apo-install'; journal_id = $journalId }
        steps           = @()
        verification    = @()
        manual_recovery = @(
            "1) 关闭占用音频的播放器；不要覆盖其他厂商 APO 值。",
            "2) 从 $journalDir\backup-endpoint-fx.json 取回 $($slot.value_name) 的原值（若原为不存在则删除该值）：HKLM\$fxPath",
            "3) 若 InprocServer32 仍指向 $targetDll，删除 HKLM\$clsidPath 与 HKLM\$inprocPath（仅当本 journal 记录属于本次安装）。",
            "4) 删除复制文件 $targetDll（仅当 SHA-256 与 journal 记录一致）。",
            "5) 手动重启音频服务或重新枚举端点，播放低音量素材确认恢复原声；核对 $journalDir\backup-endpoint-properties.json 与当前端点属性。"
        )
    }
    $saveJournal = {
        param([string]$Status)
        $journal['updated_at_utc'] = (Get-Date).ToUniversalTime().ToString('o')
        $journal['status'] = $Status
        Write-JsonFile -Path $journalPath -Object $journal
    }
    $appendStep = {
        param([string]$Name, [string]$Status, [string]$Detail, [string]$Started, [string]$Finished)
        $journal['steps'] = @($journal['steps']) + @([ordered]@{ name = $Name; status = $Status; detail = $Detail; started_utc = $Started; finished_utc = $Finished })
    }

    $fxWritten = $false
    $comRegisteredByUs = $false
    $fileCopied = $false
    $installDirCreated = $false
    $executed = New-Object System.Collections.ArrayList

    try {
        # 步骤 1：备份（先写备份文件，再写 journal）
        $stepStart = (Get-Date).ToUniversalTime().ToString('o')
        Write-JsonFile -Path (Join-Path $journalDir 'backup-endpoint-fx.json') -Object (Get-RegistryTreeSnapshot -KeyPath $fxPath)
        Write-JsonFile -Path (Join-Path $journalDir 'backup-endpoint-properties.json') -Object (Get-RegistryTreeSnapshot -KeyPath $propsPath)
        Write-JsonFile -Path (Join-Path $journalDir 'backup-clsid.json') -Object $clsidReport
        $targetState = [ordered]@{ path = $targetDll; exists = $targetFileExists; sha256 = $null }
        if ($targetFileExists) {
            try { $targetState.sha256 = (Get-FileHash -LiteralPath $targetDll -Algorithm SHA256 -ErrorAction Stop).Hash.ToLowerInvariant() } catch { $targetState.sha256 = $null }
        }
        Write-JsonFile -Path (Join-Path $journalDir 'backup-target-file.json') -Object $targetState
        & $appendStep 'backup' 'ok' ("已写出备份到 $journalDir") $stepStart ((Get-Date).ToUniversalTime().ToString('o'))
        [void]$executed.Add('backup')
        & $saveJournal 'in_progress'

        # 步骤 2：复制 DLL
        $stepStart = (Get-Date).ToUniversalTime().ToString('o')
        if (-not $targetFileExists) {
            if (-not (Test-Path -LiteralPath $InstallDir)) {
                New-Item -ItemType Directory -Path $InstallDir -Force | Out-Null
                $installDirCreated = $true
            }
            Copy-Item -LiteralPath $DllPath -Destination $targetDll -Force
            $fileCopied = $true
            $copiedHash = (Get-FileHash -LiteralPath $targetDll -Algorithm SHA256 -ErrorAction Stop).Hash.ToLowerInvariant()
            if ($copiedHash -ne $dll.sha256) { throw "复制后 SHA-256 不一致：$copiedHash != $($dll.sha256)" }
            [void]$executed.Add('copy-dll')
            & $appendStep 'copy-dll' 'ok' "已复制并校验 SHA-256：$targetDll" $stepStart ((Get-Date).ToUniversalTime().ToString('o'))
        } else {
            & $appendStep 'copy-dll' 'skipped' "目标文件已存在且哈希一致，未复制：$targetDll" $stepStart ((Get-Date).ToUniversalTime().ToString('o'))
        }
        & $saveJournal 'in_progress'

        # 步骤 3：注册 COM
        $stepStart = (Get-Date).ToUniversalTime().ToString('o')
        $regsvr = Get-Command regsvr32.exe -ErrorAction SilentlyContinue
        $regsvrExit = $null
        $regsvrDetail = 'regsvr32.exe 不可用，直接使用标准 COM 注册表项回退。'
        if ($null -ne $regsvr) {
            $process = Start-Process -FilePath $regsvr.Source -ArgumentList @('/s', $targetDll) -Wait -PassThru -WindowStyle Hidden
            $regsvrExit = $process.ExitCode
            $regsvrDetail = "regsvr32 /s 退出码=$regsvrExit（本 DLL 的 DllRegisterServer 返回 E_NOTIMPL 属预期）。"
        }
        $inprocAfterRegsvr = Get-RegistryValueRecord -KeyPath $inprocPath -Name ''
        $registered = ($null -ne $inprocAfterRegsvr -and ([string]$inprocAfterRegsvr.kind -eq 'string') -and ([string]$inprocAfterRegsvr.data -ieq $targetDll))
        if (-not $registered) {
            if (Test-LocalMachineKeyExists -KeyPath $clsidPath) { throw "CLSID 键在注册前已存在，拒绝覆盖：HKLM\$clsidPath" }
            $clsidKey = [Microsoft.Win32.Registry]::LocalMachine.CreateSubKey($clsidPath)
            try { $clsidKey.SetValue('', 'AudioLens APO', [Microsoft.Win32.RegistryValueKind]::String) } finally { $clsidKey.Close() }
            $inprocKey = [Microsoft.Win32.Registry]::LocalMachine.CreateSubKey($inprocPath)
            try {
                $inprocKey.SetValue('', $targetDll, [Microsoft.Win32.RegistryValueKind]::String)
                $inprocKey.SetValue('ThreadingModel', 'Both', [Microsoft.Win32.RegistryValueKind]::String)
            } finally { $inprocKey.Close() }
            $comRegisteredByUs = $true
            $registered = $true
            $regsvrDetail += ' 已回退为直接写入 HKLM\SOFTWARE\Classes\CLSID\{CLSID}\InprocServer32。'
        } else {
            $comRegisteredByUs = $true
        }
        $inprocCheck = Get-RegistryValueRecord -KeyPath $inprocPath -Name ''
        if ($null -eq $inprocCheck -or [string]$inprocCheck.kind -ne 'string' -or ([string]$inprocCheck.data -ine $targetDll)) {
            throw 'COM 注册读回失败：InprocServer32 未指向安装的 DLL。'
        }
        [void]$executed.Add('register-com')
        & $appendStep 'register-com' 'ok' $regsvrDetail $stepStart ((Get-Date).ToUniversalTime().ToString('o'))
        & $saveJournal 'in_progress'

        # 步骤 4：写端点 FX 关联
        $stepStart = (Get-Date).ToUniversalTime().ToString('o')
        $currentBeforeWrite = Get-RegistryValueRecord -KeyPath $fxPath -Name $slot.value_name
        if (-not (Test-ValueRecordEqual $currentBeforeWrite $beforeFxRecord)) {
            throw "写入前复检发现 $($slot.value_name) 已被其他进程修改，拒绝覆盖。"
        }
        Set-RegistryValueRecord -KeyPath $fxPath -Name $slot.value_name -Record $afterFxRecord
        $fxWritten = $true
        [void]$executed.Add('write-fx')
        $fxCheck = Get-RegistryValueRecord -KeyPath $fxPath -Name $slot.value_name
        if (-not (Test-ValueRecordEqual $fxCheck $afterFxRecord)) { throw 'FX 关联写入后读回不一致。' }
        & $appendStep 'write-fx' 'ok' "已写入 $($slot.value_name) = $script:AL_CLSID_BRACED 并读回一致。" $stepStart ((Get-Date).ToUniversalTime().ToString('o'))
        & $saveJournal 'in_progress'

        # 步骤 5：整体读回验证
        $stepStart = (Get-Date).ToUniversalTime().ToString('o')
        $dllHashNow = (Get-FileHash -LiteralPath $targetDll -Algorithm SHA256 -ErrorAction Stop).Hash.ToLowerInvariant()
        $inprocNow = Get-RegistryValueRecord -KeyPath $inprocPath -Name ''
        $fxNow = Get-RegistryValueRecord -KeyPath $fxPath -Name $slot.value_name
        $checksOk = ($dllHashNow -eq $dll.sha256) -and ($null -ne $inprocNow) -and ([string]$inprocNow.data -ieq $targetDll) -and (Test-ValueRecordEqual $fxNow $afterFxRecord)
        $journal['verification'] = @(
            [ordered]@{ item = 'dll_sha256'; expected = $dll.sha256; actual = $dllHashNow; ok = ($dllHashNow -eq $dll.sha256) }
            [ordered]@{ item = 'com_inprocserver32'; expected = $targetDll; actual = $(if ($null -eq $inprocNow) { $null } else { [string]$inprocNow.data }); ok = ($null -ne $inprocNow -and ([string]$inprocNow.data -ieq $targetDll)) }
            [ordered]@{ item = 'fx_property'; expected = $script:AL_CLSID_BRACED; actual = $(if ($null -eq $fxNow) { $null } else { [string]$fxNow.data }); ok = (Test-ValueRecordEqual $fxNow $afterFxRecord) }
            [ordered]@{ item = 'audio_engine_load'; expected = 'manual-verification-required'; actual = 'not-verified'; ok = $false }
        )
        if (-not $checksOk) { throw '整体读回验证失败。' }
        & $appendStep 'verify' 'ok' 'DLL 哈希、InprocServer32、FX 属性读回一致；音频引擎是否实际加载未验证，需人工复核。' $stepStart ((Get-Date).ToUniversalTime().ToString('o'))
        & $saveJournal 'completed'
        Write-Al "安装完成（仅完成脚本拥有的写入与读回验证）：$journalPath" -Level 'OK'
        Write-Al '注意：脚本未重启音频服务、未改默认播放/通信设备；未验证 audiodg 实际加载。退出码 0。' -Level 'WARN'
        $script:AL_INSTALL_EXIT = 0; return
    } catch {
        $failure = $_.Exception.Message
        Write-Al "安装失败：$failure" -Level 'BLOCK'
        Write-Al '开始按已执行步骤逆序自动回滚并读回验证……' -Level 'WARN'
        $rollbackErrors = @()
        $rollbackSteps = @()
        $reverse = @($executed.ToArray())
        [Array]::Reverse($reverse)
        foreach ($stepName in $reverse) {
            $rbStart = (Get-Date).ToUniversalTime().ToString('o')
            try {
                if ($stepName -eq 'write-fx') {
                    if ($null -eq $beforeFxRecord) {
                        Remove-RegistryValueByName -KeyPath $fxPath -Name $slot.value_name
                    } else {
                        Set-RegistryValueRecord -KeyPath $fxPath -Name $slot.value_name -Record $beforeFxRecord
                    }
                    $readBack = Get-RegistryValueRecord -KeyPath $fxPath -Name $slot.value_name
                    if (-not (Test-ValueRecordEqual $readBack $beforeFxRecord)) { throw 'FX 属性回滚读回与原值不一致。' }
                    $fxWritten = $false
                    $rollbackSteps += [ordered]@{ name = 'rollback-write-fx'; status = 'ok'; detail = '已还原原值并读回一致。' }
                } elseif ($stepName -eq 'register-com') {
                    if ($comRegisteredByUs -and -not $clsidReport.occupied) {
                        $inprocRollback = Get-RegistryValueRecord -KeyPath $inprocPath -Name ''
                        if ($null -ne $inprocRollback -and ([string]$inprocRollback.data -ine $targetDll)) { throw 'InprocServer32 指向未知路径，拒绝删除。' }
                        $clsidKeyObj = [Microsoft.Win32.Registry]::LocalMachine.OpenSubKey($clsidPath, $true)
                        if ($null -ne $clsidKeyObj) {
                            $clsidKeyObj.DeleteSubKeyTree('InprocServer32', $false)
                            $clsidKeyObj.Close()
                        }
                        [Microsoft.Win32.Registry]::LocalMachine.DeleteSubKeyTree($clsidPath, $false)
                    }
                    $clsidReadBack = Get-ClsidRegistrationReport -ClsidBraced $script:AL_CLSID_BRACED
                    if ($clsidReadBack.occupied -ne $clsidReport.occupied) { throw 'COM 注册回滚读回仍存在 CLSID 键。' }
                    $comRegisteredByUs = $false
                    $rollbackSteps += [ordered]@{ name = 'rollback-register-com'; status = 'ok'; detail = '已删除本次创建的 CLSID/InprocServer32 键并读回未占用。' }
                } elseif ($stepName -eq 'copy-dll') {
                    if ($fileCopied -and (Test-Path -LiteralPath $targetDll -PathType Leaf)) {
                        $hashNow = (Get-FileHash -LiteralPath $targetDll -Algorithm SHA256 -ErrorAction Stop).Hash.ToLowerInvariant()
                        if ($hashNow -ne $dll.sha256) { throw '目标 DLL 哈希已变化，拒绝删除。' }
                        Remove-Item -LiteralPath $targetDll -Force
                        if ($installDirCreated -and (Test-Path -LiteralPath $InstallDir)) {
                            $remaining = @(Get-ChildItem -LiteralPath $InstallDir -Force -ErrorAction SilentlyContinue)
                            if ($remaining.Count -eq 0) { Remove-Item -LiteralPath $InstallDir -Force }
                        }
                    }
                    if ($fileCopied -and (Test-Path -LiteralPath $targetDll)) { throw '复制文件回滚后仍存在。' }
                    $fileCopied = $false
                    $rollbackSteps += [ordered]@{ name = 'rollback-copy-dll'; status = 'ok'; detail = '已删除本次复制的 DLL 并读回不存在。' }
                }
            } catch {
                $message = $_.Exception.Message
                $rollbackErrors += "${stepName}: $message"
                $rollbackSteps += [ordered]@{ name = "rollback-$stepName"; status = 'failed'; detail = $message }
            }
        }
        foreach ($rb in $rollbackSteps) { & $appendStep $rb.name $rb.status $rb.detail ((Get-Date).ToUniversalTime().ToString('o')) ((Get-Date).ToUniversalTime().ToString('o')) }
        $journal['verification'] = @($journal['verification']) + @([ordered]@{ item = 'rollback'; ok = ($rollbackErrors.Count -eq 0); errors = $rollbackErrors })
        $finalStatus = 'failed_rolled_back'
        if ($rollbackErrors.Count -gt 0) { $finalStatus = 'failed_rollback_incomplete' }
        & $appendStep 'failure' 'error' $failure ((Get-Date).ToUniversalTime().ToString('o')) ((Get-Date).ToUniversalTime().ToString('o'))
        & $saveJournal $finalStatus
        $result = [ordered]@{
            schema_version = 1
            kind = 'audiolens-apo-install-result'
            journal_id = $journalId
            journal_path = $journalPath
            status = $finalStatus
            failure = $failure
            rollback_errors = $rollbackErrors
            rollback_steps = $rollbackSteps
            manual_recovery = $journal.manual_recovery
            journal = $journal
        }
        Write-JsonFile -Path (Join-Path $journalDir 'install-result.json') -Object $result
        if ($rollbackErrors.Count -eq 0) {
            Write-Al "已自动回滚全部已执行步骤并读回验证。journal：$journalPath。退出码 3。" -Level 'WARN'
            $script:AL_INSTALL_EXIT = 3; return
        }
        Write-Al ("自动回滚不完整，需人工恢复：{0}。journal：{1}。退出码 4。" -f ($rollbackErrors -join '；'), $journalPath) -Level 'BLOCK'
        foreach ($line in $journal.manual_recovery) { Write-Al $line -Level 'INFO' }
        $script:AL_INSTALL_EXIT = 4; return
    }
}
