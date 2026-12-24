#requires -Version 5.1
<#
.SYNOPSIS
    AudioLens APO 脚本纯逻辑离线测试（不修改系统；只读读取 DLL 做静态解析测试）。

.DESCRIPTION
    覆盖：端点 ID 解析、注册表值记录相等性、卸载冲突判定（新增/修改/删除/非本次拥有）、
    FxProperties 恢复计划、JSON journal 往返、WAVEFORMATEX 解析、PE 导出解析、FX 厂商槽识别。
    结果写入 -OutputDir（默认 artifacts\apo-install-preflight\tests\<时间戳>\unit-results.json）。
    退出码：0=全部通过；1=存在失败。
#>
[CmdletBinding()]
param(
    [string]$OutputDir,
    [string]$DllPath
)

$ErrorActionPreference = 'Stop'
try { [Console]::OutputEncoding = [System.Text.Encoding]::UTF8 } catch { }

. (Join-Path (Split-Path -Parent $PSScriptRoot) 'apo-common.ps1')

$repoRoot = Get-AudioLensRepoRoot
$stamp = New-AudioLensStamp
if ([string]::IsNullOrWhiteSpace($OutputDir)) {
    $OutputDir = Join-Path $repoRoot "artifacts\apo-install-preflight\tests\$stamp"
} elseif (-not [System.IO.Path]::IsPathRooted($OutputDir)) {
    $OutputDir = [System.IO.Path]::GetFullPath((Join-Path (Get-Location).ProviderPath $OutputDir))
}
if (-not (Test-Path -LiteralPath $OutputDir)) {
    New-Item -ItemType Directory -Path $OutputDir -Force | Out-Null
}
if ([string]::IsNullOrWhiteSpace($DllPath)) {
    $DllPath = Join-Path $repoRoot 'native\target\debug\audiolens_apo.dll'
}

$script:Results = @()
$script:Failures = 0
$script:Passed = 0

function Assert-True {
    param([bool]$Condition, [string]$Message)
    if (-not $Condition) { throw "断言失败：$Message" }
}

function Assert-Equal {
    param($Expected, $Actual, [string]$Message)
    if ($Expected -ne $Actual) { throw "断言失败：$Message（期望=$Expected，实际=$Actual）" }
}

function Invoke-TestCase {
    param([string]$Name, [scriptblock]$Body)
    try {
        & $Body
        $script:Passed++
        $script:Results += [ordered]@{ name = $Name; status = 'passed'; error = $null }
        Write-Al "PASS $Name" -Level 'OK'
    } catch {
        $script:Failures++
        $script:Results += [ordered]@{ name = $Name; status = 'failed'; error = $_.Exception.Message }
        Write-Al "FAIL $Name：$($_.Exception.Message)" -Level 'BLOCK'
    }
}

Write-Al "AudioLens APO 离线逻辑测试（$stamp）" -Level 'HEAD'
Write-Al "仓库根目录：$repoRoot" -Level 'INFO'
Write-Al "输出目录：$OutputDir" -Level 'INFO'

Invoke-TestCase 'endpoint-id-parser' {
    $render = Get-EndpointIdInfo -EndpointId '{0.0.0.00000000}.{EEBB7AEF-7FFF-4613-AF65-20CAE2FB928C}'
    Assert-True ($null -ne $render) '合法 Render 端点 ID 应可解析'
    Assert-Equal '{0.0.0.00000000}.{eebb7aef-7fff-4613-af65-20cae2fb928c}' $render.full_id 'full_id 应规范化为小写'
    Assert-Equal '{eebb7aef-7fff-4613-af65-20cae2fb928c}' $render.guid_key 'guid_key 小写'
    Assert-Equal 'Render' $render.flow 'flow=Render'
    Assert-Equal 'SOFTWARE\Microsoft\Windows\CurrentVersion\MMDevices\Audio\Render\{eebb7aef-7fff-4613-af65-20cae2fb928c}\FxProperties' $render.fx_registry_path 'FxProperties 注册表路径'
    $capture = Get-EndpointIdInfo -EndpointId '{0.0.1.00000000}.{978747d2-735e-4643-bcab-ffb0ecf60848}'
    Assert-Equal 'Capture' $capture.flow 'flow=Capture'
    Assert-True ($null -eq (Get-EndpointIdInfo -EndpointId '{eebb7aef-7fff-4613-af65-20cae2fb928c}')) '只有 GUID 应拒绝'
    Assert-True ($null -eq (Get-EndpointIdInfo -EndpointId '{0.0.2.00000000}.{eebb7aef-7fff-4613-af65-20cae2fb928c}')) '非法 flow 应拒绝'
    Assert-True ($null -eq (Get-EndpointIdInfo -EndpointId '')) '空字符串应拒绝'
}

Invoke-TestCase 'value-record-equality' {
    $a = [ordered]@{ kind = 'string'; data = '{A75DDA11-5248-42DC-91CD-0D22BF70B131}' }
    $b = [ordered]@{ kind = 'string'; data = '{A75DDA11-5248-42DC-91CD-0D22BF70B131}' }
    $c = [ordered]@{ kind = 'string'; data = '{a75dda11-5248-42dc-91cd-0d22bf70b131}' }
    Assert-True (Test-ValueRecordEqual $a $b) '相同字符串记录相等'
    Assert-True (-not (Test-ValueRecordEqual $a $c)) '字符串比较区分大小写'
    Assert-True (Test-ValueRecordEqual $null $null) '两个不存在相等'
    Assert-True (-not (Test-ValueRecordEqual $a $null)) '存在与不存在不等'
    $bin1 = [ordered]@{ kind = 'binary'; data = @(1, 2, 255) }
    $bin2 = [ordered]@{ kind = 'binary'; data = @(1, 2, 255) }
    $bin3 = [ordered]@{ kind = 'binary'; data = @(1, 2, 254) }
    Assert-True (Test-ValueRecordEqual $bin1 $bin2) '相同二进制数组相等'
    Assert-True (-not (Test-ValueRecordEqual $bin1 $bin3)) '不同二进制数组不等'
    $dw1 = [ordered]@{ kind = 'dword'; data = 1 }
    $dw2 = [ordered]@{ kind = 'dword'; data = '1' }
    Assert-True (Test-ValueRecordEqual $dw1 $dw2) 'DWORD 数字与字符串数字相等'
    Assert-True (-not (Test-ValueRecordEqual $a $dw2)) '不同 kind 不等'
    $zero = [ordered]@{ kind = 'none'; data = $null }
    Assert-True (Test-ValueRecordEqual $zero $zero) 'none 记录相等'
}

Invoke-TestCase 'restore-decision-added-field' {
    $after = [ordered]@{ kind = 'string'; data = '{A75DDA11-5248-42DC-91CD-0D22BF70B131}' }
    $r1 = Get-FieldRestoreDecision -Before $null -After $after -Current $after
    Assert-Equal 'remove' $r1.action '仍为本次写入值应删除'
    Assert-Equal 'owned-value-unchanged' $r1.reason '原因'
    $r2 = Get-FieldRestoreDecision -Before $null -After $after -Current $null
    Assert-Equal 'nochange' $r2.action '已不存在则无需操作'
    Assert-Equal 'already-absent' $r2.reason '原因'
    $other = [ordered]@{ kind = 'string'; data = '{11111111-2222-3333-4444-555555555555}' }
    $r3 = Get-FieldRestoreDecision -Before $null -After $after -Current $other
    Assert-Equal 'conflict' $r3.action '被用户/系统改为其他值应判冲突'
    Assert-Equal 'value-modified-after-install' $r3.reason '原因'
}

Invoke-TestCase 'restore-decision-changed-field' {
    $before = [ordered]@{ kind = 'string'; data = '{00000000-0000-0000-0000-000000000000}' }
    $after = [ordered]@{ kind = 'string'; data = '{A75DDA11-5248-42DC-91CD-0D22BF70B131}' }
    $r1 = Get-FieldRestoreDecision -Before $before -After $after -Current $after
    Assert-Equal 'restore' $r1.action '仍为本次写入值应还原原值'
    $r2 = Get-FieldRestoreDecision -Before $before -After $after -Current $before
    Assert-Equal 'nochange' $r2.action '已等于原值'
    $r3 = Get-FieldRestoreDecision -Before $before -After $after -Current ([ordered]@{ kind = 'string'; data = '{99999999-0000-0000-0000-000000000000}' })
    Assert-Equal 'conflict' $r3.action '被再次修改应判冲突'
}

Invoke-TestCase 'restore-decision-removed-field-and-not-owned' {
    $before = [ordered]@{ kind = 'multistring'; data = @('{CLSID-A}', '{CLSID-B}') }
    $r1 = Get-FieldRestoreDecision -Before $before -After $null -Current $null
    Assert-Equal 'restore' $r1.action '本次删除且当前仍不存在应还原'
    $r2 = Get-FieldRestoreDecision -Before $before -After $null -Current $before
    Assert-Equal 'nochange' $r2.action '已还原'
    $r3 = Get-FieldRestoreDecision -Before $before -After $null -Current ([ordered]@{ kind = 'multistring'; data = @('{CLSID-C}') })
    Assert-Equal 'conflict' $r3.action '被重新创建为不同值应冲突'
    $same = [ordered]@{ kind = 'string'; data = 'unchanged' }
    $r4 = Get-FieldRestoreDecision -Before $same -After $same -Current ([ordered]@{ kind = 'string'; data = 'changed-by-other' })
    Assert-Equal 'skip' $r4.action '非本次拥有的字段应跳过'
    Assert-Equal 'not-owned' $r4.reason '原因'
}

Invoke-TestCase 'fx-restore-plan-mixed' {
    $writes = @(
        [ordered]@{ name = '{d04e05a6-594b-4fb6-a80d-01af5eed7d1d},5'; before = $null; after = [ordered]@{ kind = 'string'; data = '{A75DDA11-5248-42DC-91CD-0D22BF70B131}' } },
        [ordered]@{ name = '{d04e05a6-594b-4fb6-a80d-01af5eed7d1d},13'; before = [ordered]@{ kind = 'multistring'; data = @('{X}') }; after = [ordered]@{ kind = 'multistring'; data = @('{Y}') } }
    )
    $current = @(
        [ordered]@{ name = '{D04E05A6-594B-4FB6-A80D-01AF5EED7D1D},5'; kind = 'string'; data = '{A75DDA11-5248-42DC-91CD-0D22BF70B131}' },
        [ordered]@{ name = '{d04e05a6-594b-4fb6-a80d-01af5eed7d1d},13'; kind = 'multistring'; data = @('{Z}') }
    )
    $plan = @(Get-FxRestorePlan -FxWrites $writes -CurrentRecords $current)
    Assert-Equal 2 $plan.Count '应生成 2 条计划'
    Assert-Equal 'remove' $plan[0].action '新增值应删除（值名大小写不敏感匹配）'
    Assert-Equal 'conflict' $plan[1].action '被修改的多字符串应判冲突'
}

Invoke-TestCase 'journal-json-roundtrip' {
    $fixtureDir = Join-Path $OutputDir 'fixtures'
    $journalPath = Join-Path $fixtureDir 'journal.json'
    $binaryBefore = [ordered]@{ kind = 'binary'; data = @(65, 0, 0, 0, 1, 0, 0, 0, 254, 255) }
    $after = [ordered]@{ kind = 'string'; data = '{A75DDA11-5248-42DC-91CD-0D22BF70B131}' }
    $journal = [ordered]@{
        journal_version = 1
        journal_id      = 'unit-test-journal'
        status          = 'completed'
        ownership       = [ordered]@{ owned_by = 'audiolens-apo-install'; journal_id = 'unit-test-journal' }
        scope           = [ordered]@{
            endpoint_fx_registry_path = 'HKLM\SOFTWARE\Microsoft\Windows\CurrentVersion\MMDevices\Audio\Render\{eebb7aef-7fff-4613-af65-20cae2fb928c}\FxProperties'
            fx_writes                 = @(
                [ordered]@{ name = '{d04e05a6-594b-4fb6-a80d-01af5eed7d1d},5'; before = $null; after = $after },
                [ordered]@{ name = '{d04e05a6-594b-4fb6-a80d-01af5eed7d1d},13'; before = $binaryBefore; after = $binaryBefore }
            )
        }
    }
    Write-JsonFile -Path $journalPath -Object $journal
    $loaded = Read-JsonFile -Path $journalPath
    Assert-Equal 'completed' $loaded.status '状态往返'
    $writes = @($loaded.scope.fx_writes)
    Assert-Equal 2 $writes.Count '数组长度往返'
    Assert-True ($null -eq $writes[0].before) 'null before 往返'
    Assert-Equal '{A75DDA11-5248-42DC-91CD-0D22BF70B131}' $writes[0].after.data 'after 值往返'
    $binaryLoaded = $writes[1].before
    Assert-True (Test-ValueRecordEqual $binaryBefore $binaryLoaded) '二进制记录往返后仍相等'
    $plan = @(Get-FxRestorePlan -FxWrites $writes -CurrentRecords @(
        [ordered]@{ name = '{d04e05a6-594b-4fb6-a80d-01af5eed7d1d},5'; kind = 'string'; data = '{A75DDA11-5248-42DC-91CD-0D22BF70B131}' }
    ))
    Assert-Equal 'remove' $plan[0].action '往返后的计划判定：新增值删除'
    Assert-Equal 'skip' $plan[1].action '往返后的计划判定：before==after 非本次拥有'
}

Invoke-TestCase 'audio-format-blob-parser' {
    $blob = [byte[]](0x41, 0, 0, 0, 1, 0, 0, 0, 0xFE, 0xFF, 2, 0, 0x80, 0xBB, 0, 0, 0, 0xDC, 5, 0, 8, 0, 0x20, 0, 0x16, 0, 0x18, 0, 3, 0, 0, 0, 1, 0, 0, 0, 0, 0, 0x10, 0, 0x80, 0, 0, 0xAA, 0, 0x38, 0x9B, 0x71)
    $parsed = ConvertFrom-AudioFormatBlob -Bytes $blob
    Assert-True ($null -ne $parsed) '解析 48k/2ch/32bit blob'
    Assert-Equal 8 $parsed.offset '封装头偏移 8'
    Assert-Equal 2 $parsed.channels 'channels'
    Assert-Equal 48000 $parsed.sample_rate 'sample_rate'
    Assert-Equal 32 $parsed.bits_per_sample 'bits'
    Assert-Equal 24 $parsed.valid_bits_per_sample 'valid bits'
    Assert-Equal 0xFFFE $parsed.format_tag 'format tag'
    Assert-Equal '{00000001-0000-0010-8000-00aa00389b71}' $parsed.sub_format 'PCM subformat'
    $pcm = [byte[]](1, 0, 2, 0, 0x44, 0xAC, 0, 0, 0x10, 0xB1, 2, 0, 4, 0, 16, 0, 0, 0)
    $pcmParsed = ConvertFrom-AudioFormatBlob -Bytes $pcm
    Assert-Equal 0 $pcmParsed.offset '原始 WAVEFORMATEX 偏移 0'
    Assert-Equal 44100 $pcmParsed.sample_rate '44100Hz'
    Assert-Equal 16 $pcmParsed.bits_per_sample '16bit'
    Assert-True ($null -eq (ConvertFrom-AudioFormatBlob -Bytes ([byte[]](1, 2, 3)))) '过短输入返回 null'
}

Invoke-TestCase 'fx-association-summary' {
    $records = @(
        [ordered]@{ name = '{d04e05a6-594b-4fb6-a80d-01af5eed7d1d},5'; kind = 'string'; data = '{00000000-0000-0000-0000-000000000000}' },
        [ordered]@{ name = '{D04E05A6-594B-4FB6-A80D-01AF5EED7D1D},13'; kind = 'multistring'; data = @('{670173E3-78CF-11E5-A837-0800200C9A66}', '{00000000-0000-0000-0000-000000000000}') },
        [ordered]@{ name = '{d04e05a6-594b-4fb6-a80d-01af5eed7d1d},6'; kind = 'string'; data = '{13AB3EBD-137E-4903-9D89-60BE8277FD17}' }
    )
    $summary = Get-FxAssociationSummary -FxRecords $records
    Assert-True ($null -eq $summary.target_slots.StreamEffect) '零 GUID 槽视为空'
    Assert-Equal '{13AB3EBD-137E-4903-9D89-60BE8277FD17}' $summary.target_slots.ModeEffect 'ModeEffect 值'
    Assert-True $summary.has_any_vendor_fx '存在厂商 FX'
    $pids = @($summary.occupied_vendor_fx | ForEach-Object { $_.pid })
    Assert-True ($pids -contains 13) '识别 CompositeFX pid 13（大小写不敏感）'
    Assert-True ($pids -contains 6) '识别 ModeEffect pid 6'
    $clean = Get-FxAssociationSummary -FxRecords @()
    Assert-True (-not $clean.has_any_vendor_fx) '空记录无厂商 FX'
}

Invoke-TestCase 'com-and-file-decisions' {
    $dll = 'C:\Program Files\AudioLens\APO\audiolens_apo.dll'
    $afterCom = [ordered]@{ kind = 'string'; data = $dll }
    $r1 = Get-FieldRestoreDecision -Before $null -After $afterCom -Current ([ordered]@{ kind = 'string'; data = $dll })
    Assert-Equal 'remove' $r1.action 'COM 仍指向本次 DLL 应删除'
    $r2 = Get-FieldRestoreDecision -Before $null -After $afterCom -Current $null
    Assert-Equal 'nochange' $r2.action 'COM 已不存在'
    $r3 = Get-FieldRestoreDecision -Before $null -After $afterCom -Current ([ordered]@{ kind = 'string'; data = 'C:\Other\x.dll' })
    Assert-Equal 'conflict' $r3.action 'COM 指向其他 DLL 应冲突'
    $hash = 'a' * 64
    $afterFile = [ordered]@{ kind = 'file-sha256'; data = $hash }
    $f1 = Get-FieldRestoreDecision -Before $null -After $afterFile -Current ([ordered]@{ kind = 'file-sha256'; data = $hash })
    Assert-Equal 'remove' $f1.action '哈希一致应删除'
    $f2 = Get-FieldRestoreDecision -Before $null -After $afterFile -Current ([ordered]@{ kind = 'file-sha256'; data = ('b' * 64) })
    Assert-Equal 'conflict' $f2.action '哈希不同应冲突（不删除用户文件）'
    $f3 = Get-FieldRestoreDecision -Before $null -After $afterFile -Current $null
    Assert-Equal 'nochange' $f3.action '文件已不存在'
}

Invoke-TestCase 'pe-export-parser-real-dll' {
    if (-not (Test-Path -LiteralPath $DllPath -PathType Leaf)) {
        Write-Al "跳过：DLL 不存在 $DllPath" -Level 'WARN'
        return
    }
    $pe = Get-PeExportInfo -Path $DllPath
    Assert-True $pe.parsed 'PE 解析成功'
    Assert-True ($null -eq $pe.error) '无解析错误'
    Assert-Equal '0x8664' $pe.machine 'x64 架构'
    Assert-True $pe.is_dll '具备 DLL 标志'
    Assert-Equal 0 $pe.missing_required.Count '必需导出齐全'
    foreach ($name in $script:AL_REQUIRED_EXPORTS) {
        Assert-True ($pe.exports -contains $name) "导出包含 $name"
    }
}

Invoke-TestCase 'dll-signing-report-readonly' {
    if (-not (Test-Path -LiteralPath $DllPath -PathType Leaf)) {
        Write-Al "跳过：DLL 不存在 $DllPath" -Level 'WARN'
        return
    }
    $report = Get-DllSigningReport -Path $DllPath
    Assert-True $report.exists 'exists=true'
    Assert-Equal 64 ([string]$report.sha256).Length 'SHA-256 长度 64'
    Assert-True (-not [string]::IsNullOrWhiteSpace([string]$report.signature_status)) '签名状态非空'
    if ($report.signature_status -eq 'NotSigned') {
        Assert-True (-not $report.is_trusted) '未签名不得视为受信任'
        Assert-True ($null -eq $report.signer_subject) '未签名无签名者'
    }
}

$result = [ordered]@{
    schema_version   = 1
    kind             = 'audiolens-apo-script-unit-tests'
    generated_at_utc = (Get-Date).ToUniversalTime().ToString('o')
    read_only        = $true
    dll_path         = $DllPath
    passed           = $script:Passed
    failed           = $script:Failures
    tests            = @($script:Results)
}
$resultPath = Join-Path $OutputDir 'unit-results.json'
Write-JsonFile -Path $resultPath -Object $result
Write-Al ("结果：通过 {0} 项，失败 {1} 项；报告 {2}" -f $script:Passed, $script:Failures, $resultPath) -Level $(if ($script:Failures -eq 0) { 'OK' } else { 'BLOCK' })
if ($script:Failures -gt 0) { exit 1 }
exit 0
