#requires -Version 5.1
<#
    AudioLens APO 安装/卸载脚本共享逻辑。
    由 apo-preflight.ps1 / apo-install.ps1 / apo-uninstall.ps1 / tests 通过 dot-source 载入。
    约定：Get-*、Test-*、Convert* 函数只读；Set-/Remove- 注册表辅助函数仅在 -Apply 路径中调用。
    本文件不执行任何系统修改。
#>

$script:AL_SCRIPT_DIR = $PSScriptRoot

# 与 native/apo/src/ids.rs、native/apo/control.h 一致。
$script:AL_CLSID = 'A75DDA11-5248-42DC-91CD-0D22BF70B131'
$script:AL_CLSID_BRACED = '{A75DDA11-5248-42DC-91CD-0D22BF70B131}'
$script:AL_ZERO_GUID = '{00000000-0000-0000-0000-000000000000}'
$script:AL_MMDEVICES_AUDIO = 'SOFTWARE\Microsoft\Windows\CurrentVersion\MMDevices\Audio'
$script:AL_FX_FMTID = '{d04e05a6-594b-4fb6-a80d-01af5eed7d1d}'

# PKEY_FX_* 定义来自 Windows SDK audioenginebaseapo.h（fmtid {D04E05A6-594B-4FB6-A80D-01AF5EED7D1D}）。
$script:AL_FX_SLOTS = @(
    [ordered]@{ pid = 5; label = 'StreamEffect'; name = 'PKEY_FX_StreamEffectClsid'; value_name = '{d04e05a6-594b-4fb6-a80d-01af5eed7d1d},5' },
    [ordered]@{ pid = 6; label = 'ModeEffect'; name = 'PKEY_FX_ModeEffectClsid'; value_name = '{d04e05a6-594b-4fb6-a80d-01af5eed7d1d},6' },
    [ordered]@{ pid = 7; label = 'EndpointEffect'; name = 'PKEY_FX_EndpointEffectClsid'; value_name = '{d04e05a6-594b-4fb6-a80d-01af5eed7d1d},7' }
)
# 可能携带第三方/厂商 APO CLSID 的 FX 属性槽（Stream/Mode/Endpoint、Offload、CompositeFX）。
$script:AL_VENDOR_FX_PIDS = @(5, 6, 7, 11, 12, 13, 14, 15, 19, 20)

$script:AL_PROP_FRIENDLY_NAME = '{a45c254e-df1c-4efd-8020-67d146a850e0},2'
$script:AL_PROP_DEVICE_DESC = '{b3f8fa53-0004-438e-9003-51a46e139bfc},6'
$script:AL_PROP_DEVICE_FORMAT = '{f19f064d-082c-4e27-bc73-6882a1bb8e4c},0'
$script:AL_PROP_FORM_FACTOR = '{1da5d803-d492-4edd-8c23-e0c0ffee7f0e},0'

$script:AL_REQUIRED_EXPORTS = @(
    'DllGetClassObject',
    'DllCanUnloadNow',
    'DllRegisterServer',
    'DllUnregisterServer',
    'AudioLensSetControl',
    'AudioLensGetReceipt'
)

# ---------------------------------------------------------------------------
# 基础工具
# ---------------------------------------------------------------------------

function Get-AudioLensRepoRoot {
    return (Resolve-Path (Join-Path $script:AL_SCRIPT_DIR '..\..')).Path
}

function New-AudioLensStamp {
    return (Get-Date).ToString('yyyyMMdd-HHmmss')
}

function Write-Al {
    param(
        [Parameter(Mandatory = $true)][string]$Message,
        [ValidateSet('INFO', 'OK', 'WARN', 'BLOCK', 'STEP', 'HEAD')][string]$Level = 'INFO'
    )
    $color = 'Gray'
    switch ($Level) {
        'OK' { $color = 'Green' }
        'WARN' { $color = 'Yellow' }
        'BLOCK' { $color = 'Red' }
        'STEP' { $color = 'Cyan' }
        'HEAD' { $color = 'Cyan' }
    }
    if ($Level -eq 'HEAD') {
        Write-Host ''
        Write-Host "=== $Message ===" -ForegroundColor $color
    } else {
        Write-Host "[$Level] $Message" -ForegroundColor $color
    }
}

function Test-IsAdministrator {
    try {
        $identity = [Security.Principal.WindowsIdentity]::GetCurrent()
        $principal = New-Object Security.Principal.WindowsPrincipal($identity)
        return $principal.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)
    } catch {
        return $false
    }
}

function Write-JsonFile {
    param(
        [Parameter(Mandatory = $true)][string]$Path,
        [Parameter(Mandatory = $true)]$Object
    )
    $dir = Split-Path -Parent $Path
    if ($dir -and -not (Test-Path -LiteralPath $dir)) {
        New-Item -ItemType Directory -Path $dir -Force | Out-Null
    }
    $json = $Object | ConvertTo-Json -Depth 16
    [System.IO.File]::WriteAllText($Path, $json, (New-Object System.Text.UTF8Encoding($false)))
}

function Read-JsonFile {
    param([Parameter(Mandatory = $true)][string]$Path)
    return (Get-Content -LiteralPath $Path -Raw -Encoding UTF8 | ConvertFrom-Json)
}

# ---------------------------------------------------------------------------
# 注册表只读访问与值记录（保留类型，便于 JSON 备份与精确比较）
# ---------------------------------------------------------------------------

function Test-LocalMachineKeyExists {
    param([Parameter(Mandatory = $true)][string]$KeyPath)
    $key = $null
    try {
        $key = [Microsoft.Win32.Registry]::LocalMachine.OpenSubKey($KeyPath, $false)
    } catch {
        return $false
    }
    if ($null -eq $key) { return $false }
    $key.Close()
    return $true
}

function ConvertTo-ValueRecord {
    param($Value, $Kind)
    $kindText = [string]$Kind
    switch ($kindText) {
        'Binary' {
            $bytes = @()
            if ($null -ne $Value) {
                foreach ($item in $Value) { $bytes += [int]$item }
            }
            return [ordered]@{ kind = 'binary'; data = $bytes }
        }
        'MultiString' {
            $items = @()
            if ($null -ne $Value) {
                foreach ($item in $Value) { $items += [string]$item }
            }
            return [ordered]@{ kind = 'multistring'; data = $items }
        }
        'DWord' { return [ordered]@{ kind = 'dword'; data = [int64]$Value } }
        'QWord' { return [ordered]@{ kind = 'qword'; data = [int64]$Value } }
        'None' { return [ordered]@{ kind = 'none'; data = $null } }
        'ExpandString' { return [ordered]@{ kind = 'expandstring'; data = [string]$Value } }
        default { return [ordered]@{ kind = 'string'; data = [string]$Value } }
    }
}

function Get-RegistryValueRecords {
    param([Parameter(Mandatory = $true)][string]$KeyPath)
    $key = $null
    try {
        $key = [Microsoft.Win32.Registry]::LocalMachine.OpenSubKey($KeyPath, $false)
    } catch {
        return $null
    }
    if ($null -eq $key) { return $null }
    try {
        $names = @($key.GetValueNames()) | Sort-Object
        $records = @()
        foreach ($name in $names) {
            $kind = $key.GetValueKind($name)
            $raw = $key.GetValue($name, $null, [Microsoft.Win32.RegistryValueOptions]::DoNotExpandEnvironmentNames)
            $record = ConvertTo-ValueRecord -Value $raw -Kind $kind
            $records += [ordered]@{ name = [string]$name; kind = $record.kind; data = $record.data }
        }
        return $records
    } finally {
        $key.Close()
    }
}

function Get-RegistryValueRecord {
    param(
        [Parameter(Mandatory = $true)][string]$KeyPath,
        [Parameter(Mandatory = $true)][string]$Name
    )
    $key = $null
    try {
        $key = [Microsoft.Win32.Registry]::LocalMachine.OpenSubKey($KeyPath, $false)
    } catch {
        return $null
    }
    if ($null -eq $key) { return $null }
    try {
        $found = $false
        foreach ($existing in @($key.GetValueNames())) {
            if ($existing -ieq $Name) { $found = $true; break }
        }
        if (-not $found) { return $null }
        $kind = $key.GetValueKind($Name)
        $raw = $key.GetValue($Name, $null, [Microsoft.Win32.RegistryValueOptions]::DoNotExpandEnvironmentNames)
        $record = ConvertTo-ValueRecord -Value $raw -Kind $kind
        return [ordered]@{ name = $Name; kind = $record.kind; data = $record.data }
    } finally {
        $key.Close()
    }
}

function Get-RegistryDwordValue {
    param(
        [Parameter(Mandatory = $true)][string]$KeyPath,
        [Parameter(Mandatory = $true)][string]$Name
    )
    $key = $null
    try {
        $key = [Microsoft.Win32.Registry]::LocalMachine.OpenSubKey($KeyPath, $false)
    } catch {
        return $null
    }
    if ($null -eq $key) { return $null }
    try {
        $value = $key.GetValue($Name, $null)
        if ($null -eq $value) { return $null }
        return [int64]$value
    } finally {
        $key.Close()
    }
}

# 只读快照：返回某键（如 FxProperties）的值记录及一级子键值记录，用于完整备份与人工恢复。
function Get-RegistryTreeSnapshot {
    param([Parameter(Mandatory = $true)][string]$KeyPath)
    $exists = Test-LocalMachineKeyExists -KeyPath $KeyPath
    $snapshot = [ordered]@{
        key_path = "HKLM\$KeyPath"
        exists   = $exists
        values   = @()
        subkeys  = @()
    }
    if (-not $exists) { return $snapshot }
    $key = $null
    try {
        $key = [Microsoft.Win32.Registry]::LocalMachine.OpenSubKey($KeyPath, $false)
    } catch {
        $snapshot.exists = $false
        return $snapshot
    }
    if ($null -eq $key) { $snapshot.exists = $false; return $snapshot }
    try {
        $snapshot.values = @(Get-RegistryValueRecords -KeyPath $KeyPath)
        foreach ($subName in (@($key.GetSubKeyNames()) | Sort-Object)) {
            $subPath = "$KeyPath\$subName"
            $snapshot.subkeys += [ordered]@{
                name   = [string]$subName
                values = @(Get-RegistryValueRecords -KeyPath $subPath)
            }
        }
    } finally {
        $key.Close()
    }
    return $snapshot
}

function Get-RegistryStringValue {
    param(
        [Parameter(Mandatory = $true)][string]$KeyPath,
        [Parameter(Mandatory = $true)][string]$Name
    )
    $key = $null
    try {
        $key = [Microsoft.Win32.Registry]::LocalMachine.OpenSubKey($KeyPath, $false)
    } catch {
        return $null
    }
    if ($null -eq $key) { return $null }
    try {
        $value = $key.GetValue($Name, $null, [Microsoft.Win32.RegistryValueOptions]::DoNotExpandEnvironmentNames)
        if ($null -eq $value) { return $null }
        return [string]$value
    } finally {
        $key.Close()
    }
}

# 仅在 -Apply 路径中调用的写入辅助；调用前必须已有备份与 journal。
function Set-RegistryValueRecord {
    param(
        [Parameter(Mandatory = $true)][string]$KeyPath,
        [Parameter(Mandatory = $true)][string]$Name,
        [Parameter(Mandatory = $true)]$Record
    )
    $key = [Microsoft.Win32.Registry]::LocalMachine.OpenSubKey($KeyPath, $true)
    if ($null -eq $key) { throw "无法以写入方式打开注册表键：HKLM\$KeyPath" }
    try {
        switch ([string]$Record.kind) {
            'binary' {
                $bytes = New-Object byte[] @($Record.data).Count
                $index = 0
                foreach ($item in @($Record.data)) { $bytes[$index] = [byte][int]$item; $index++ }
                $key.SetValue($Name, $bytes, [Microsoft.Win32.RegistryValueKind]::Binary)
            }
            'multistring' {
                $items = @()
                foreach ($item in @($Record.data)) { $items += [string]$item }
                $key.SetValue($Name, [string[]]$items, [Microsoft.Win32.RegistryValueKind]::MultiString)
            }
            'dword' { $key.SetValue($Name, [int][int64]$Record.data, [Microsoft.Win32.RegistryValueKind]::DWord) }
            'qword' { $key.SetValue($Name, [int64]$Record.data, [Microsoft.Win32.RegistryValueKind]::QWord) }
            'expandstring' { $key.SetValue($Name, [string]$Record.data, [Microsoft.Win32.RegistryValueKind]::ExpandString) }
            default { $key.SetValue($Name, [string]$Record.data, [Microsoft.Win32.RegistryValueKind]::String) }
        }
    } finally {
        $key.Close()
    }
}

function Remove-RegistryValueByName {
    param(
        [Parameter(Mandatory = $true)][string]$KeyPath,
        [Parameter(Mandatory = $true)][string]$Name
    )
    $key = [Microsoft.Win32.Registry]::LocalMachine.OpenSubKey($KeyPath, $true)
    if ($null -eq $key) { throw "无法以写入方式打开注册表键：HKLM\$KeyPath" }
    try {
        $key.DeleteValue($Name, $false)
    } finally {
        $key.Close()
    }
}

# ---------------------------------------------------------------------------
# 纯逻辑：值记录比较与卸载冲突判定
# ---------------------------------------------------------------------------

function ConvertTo-RecordTable {
    param($Records)
    $table = @{}
    if ($null -eq $Records) { return $table }
    foreach ($record in @($Records)) {
        if ($null -eq $record) { continue }
        $name = [string]$record.name
        if ($name) { $table[$name] = $record }
    }
    return $table
}

function Get-RecordDataArray {
    param($Data)
    if ($null -eq $Data) { return @() }
    return @($Data)
}

function Test-ValueRecordEqual {
    param($Left, $Right)
    if ($null -eq $Left -and $null -eq $Right) { return $true }
    if ($null -eq $Left -or $null -eq $Right) { return $false }
    $leftKind = [string]$Left.kind
    $rightKind = [string]$Right.kind
    if ($leftKind -ne $rightKind) { return $false }
    if ($leftKind -eq 'none') { return $true }
    if ($leftKind -eq 'binary') {
        $a = @(Get-RecordDataArray $Left.data)
        $b = @(Get-RecordDataArray $Right.data)
        if ($a.Count -ne $b.Count) { return $false }
        for ($i = 0; $i -lt $a.Count; $i++) {
            if ([int]$a[$i] -ne [int]$b[$i]) { return $false }
        }
        return $true
    }
    if ($leftKind -eq 'multistring') {
        $a = @(Get-RecordDataArray $Left.data)
        $b = @(Get-RecordDataArray $Right.data)
        if ($a.Count -ne $b.Count) { return $false }
        for ($i = 0; $i -lt $a.Count; $i++) {
            if ([string]$a[$i] -cne [string]$b[$i]) { return $false }
        }
        return $true
    }
    if ($leftKind -eq 'dword' -or $leftKind -eq 'qword') {
        return ([int64]$Left.data -eq [int64]$Right.data)
    }
    return ([string]$Left.data -ceq [string]$Right.data)
}

<#
    卸载/回滚时逐字段判定。Before=安装前备份值记录（$null 表示不存在），
    After=本次安装写入后应读回的值记录（$null 表示本次删除），Current=当前系统值记录。
    返回 @{ action = 'remove'|'restore'|'nochange'|'skip'|'conflict'; reason = '...' }。
    - 只撤销本次拥有且之后未被再次修改的值；当前值与 After 不一致即判冲突，绝不覆盖。
#>
function Get-FieldRestoreDecision {
    param($Before, $After, $Current)
    if ((Test-ValueRecordEqual $Before $After)) {
        # 本次安装没有改变该字段，不属于本次拥有。
        return [ordered]@{ action = 'skip'; reason = 'not-owned' }
    }
    if ($null -eq $Before) {
        # 本次新增。
        if ($null -eq $Current) { return [ordered]@{ action = 'nochange'; reason = 'already-absent' } }
        if (Test-ValueRecordEqual $Current $After) { return [ordered]@{ action = 'remove'; reason = 'owned-value-unchanged' } }
        return [ordered]@{ action = 'conflict'; reason = 'value-modified-after-install' }
    }
    if ($null -eq $After) {
        # 本次删除。
        if ($null -eq $Current) { return [ordered]@{ action = 'restore'; reason = 'owned-removal-unchanged' } }
        if (Test-ValueRecordEqual $Current $Before) { return [ordered]@{ action = 'nochange'; reason = 'already-restored' } }
        return [ordered]@{ action = 'conflict'; reason = 'value-recreated-differently' }
    }
    # 本次修改了原有值。
    if (Test-ValueRecordEqual $Current $Before) { return [ordered]@{ action = 'nochange'; reason = 'already-restored' } }
    if (Test-ValueRecordEqual $Current $After) { return [ordered]@{ action = 'restore'; reason = 'owned-value-unchanged' } }
    return [ordered]@{ action = 'conflict'; reason = 'value-modified-after-install' }
}

function Format-ValueRecord {
    param($Record)
    if ($null -eq $Record) { return '(不存在)' }
    $kind = [string]$Record.kind
    if ($kind -eq 'none') { return '(空值)' }
    if ($kind -eq 'binary') {
        $items = @(Get-RecordDataArray $Record.data)
        $hex = @()
        $limit = [Math]::Min($items.Count, 32)
        for ($i = 0; $i -lt $limit; $i++) { $hex += ([int]$items[$i]).ToString('x2') }
        $text = ($hex -join ' ')
        if ($items.Count -gt $limit) { $text += ' ...' }
        return "binary[$($items.Count)] $text"
    }
    if ($kind -eq 'multistring') {
        return 'multistring[' + (@(Get-RecordDataArray $Record.data) -join ' | ') + ']'
    }
    return "$kind $($Record.data)"
}

# 由 journal 的 fx_writes 与当前 FxProperties 快照计算逐项恢复计划（纯逻辑，不读写系统）。
function Get-FxRestorePlan {
    param($FxWrites, $CurrentRecords)
    $currentTable = ConvertTo-RecordTable -Records $CurrentRecords
    $plan = @()
    foreach ($write in @($FxWrites)) {
        if ($null -eq $write) { continue }
        $name = [string]$write.name
        $before = $write.before
        $after = $write.after
        $current = $currentTable[$name]
        $decision = Get-FieldRestoreDecision -Before $before -After $after -Current $current
        $plan += [ordered]@{
            name    = $name
            action  = $decision.action
            reason  = $decision.reason
            before  = $before
            after   = $after
            current = $current
        }
    }
    return $plan
}

# 载入只读诊断辅助（同目录，执行于当前作用域）。
. (Join-Path $PSScriptRoot 'apo-inspect-dll.ps1')
. (Join-Path $PSScriptRoot 'apo-inspect-system.ps1')
