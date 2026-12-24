#requires -Version 5.1
<#
    AudioLens APO 只读系统检查：端点/格式/FX 关联、CLSID、签名策略、音频服务、事件日志、环境。
    由 apo-common.ps1 dot-source；不修改系统。
#>

# ---------------------------------------------------------------------------
# 端点 ID、格式解析与只读清单
# ---------------------------------------------------------------------------

function Get-EndpointIdInfo {
    param([string]$EndpointId)
    if ([string]::IsNullOrWhiteSpace($EndpointId)) { return $null }
    $trimmed = $EndpointId.Trim()
    $pattern = '^\{0\.0\.(?<flow>[01])\.00000000\}\.(?<guid>\{[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}\})$'
    $match = [regex]::Match($trimmed, $pattern)
    if (-not $match.Success) { return $null }
    $flowCode = $match.Groups['flow'].Value
    $flow = 'Render'
    if ($flowCode -eq '1') { $flow = 'Capture' }
    $guidKey = $match.Groups['guid'].Value.ToLowerInvariant()
    $fullId = '{0.0.' + $flowCode + '.00000000}.' + $guidKey
    return [ordered]@{
        full_id                 = $fullId
        guid_key                = $guidKey
        flow                    = $flow
        flow_code               = $flowCode
        endpoint_key            = "$script:AL_MMDEVICES_AUDIO\$flow\$guidKey"
        properties_registry_path = "$script:AL_MMDEVICES_AUDIO\$flow\$guidKey\Properties"
        fx_registry_path        = "$script:AL_MMDEVICES_AUDIO\$flow\$guidKey\FxProperties"
    }
}

<#
    解析 PKEY_AudioEngine_DeviceFormat 的 REG_BINARY 备份。
    实测 Windows 11 的该值前 8 字节为封装头，WAVEFORMATEX(TENSIBLE) 从偏移 8 开始；
    这里兼容从偏移 0 开始的原始 WAVEFORMATEX。
#>
function ConvertFrom-AudioFormatBlob {
    param([byte[]]$Bytes)
    if ($null -eq $Bytes) { return $null }
    $bytes = [byte[]]$Bytes
    if ($bytes.Length -lt 18) { return $null }
    $offset = 0
    $tag0 = [BitConverter]::ToUInt16($bytes, 0)
    $tag8 = 0
    if ($bytes.Length -ge 26) { $tag8 = [BitConverter]::ToUInt16($bytes, 8) }
    $validTags = @(1, 3, 6, 7, 0xFFFE)
    if (($validTags -notcontains $tag0) -and ($validTags -contains $tag8)) { $offset = 8 }
    $tag = [BitConverter]::ToUInt16($bytes, $offset)
    $channels = [BitConverter]::ToUInt16($bytes, $offset + 2)
    $sampleRate = [BitConverter]::ToUInt32($bytes, $offset + 4)
    $avgBytes = [BitConverter]::ToUInt32($bytes, $offset + 8)
    $blockAlign = [BitConverter]::ToUInt16($bytes, $offset + 12)
    $bits = [BitConverter]::ToUInt16($bytes, $offset + 14)
    $validBits = $null
    $channelMask = $null
    $subFormat = $null
    if ($tag -eq 0xFFFE -and $bytes.Length -ge ($offset + 40)) {
        $validBits = [BitConverter]::ToUInt16($bytes, $offset + 18)
        $channelMask = [BitConverter]::ToUInt32($bytes, $offset + 20)
        $guidBytes = New-Object byte[] 16
        [Array]::Copy($bytes, $offset + 24, $guidBytes, 0, 16)
        $guid = New-Object System.Guid -ArgumentList (, $guidBytes)
        $subFormat = '{' + $guid.ToString() + '}'
    }
    $tagName = '0x' + $tag.ToString('x4')
    if ($tag -eq 1) { $tagName = 'PCM' }
    if ($tag -eq 3) { $tagName = 'IEEE_FLOAT' }
    if ($tag -eq 0xFFFE) { $tagName = 'EXTENSIBLE' }
    return [ordered]@{
        offset               = $offset
        format_tag           = $tag
        format_tag_hex       = '0x' + $tag.ToString('x4')
        format_tag_name      = $tagName
        channels             = [int]$channels
        sample_rate          = [int64]$sampleRate
        avg_bytes_per_sec    = [int64]$avgBytes
        block_align          = [int]$blockAlign
        bits_per_sample      = [int]$bits
        valid_bits_per_sample = if ($null -eq $validBits) { $null } else { [int]$validBits }
        channel_mask         = if ($null -eq $channelMask) { $null } else { [int64]$channelMask }
        sub_format           = $subFormat
    }
}

function Get-RegistryRecordClsids {
    param($Record)
    if ($null -eq $Record) { return @() }
    $kind = [string]$Record.kind
    $values = @()
    if ($kind -eq 'string') {
        if (-not [string]::IsNullOrWhiteSpace([string]$Record.data)) { $values += [string]$Record.data }
    } elseif ($kind -eq 'multistring') {
        foreach ($item in @($Record.data)) {
            if (-not [string]::IsNullOrWhiteSpace([string]$item)) { $values += [string]$item }
        }
    }
    $filtered = @()
    foreach ($value in $values) {
        if ($value -ine $script:AL_ZERO_GUID) { $filtered += $value }
    }
    return $filtered
}

function Get-FxAssociationSummary {
    param($FxRecords)
    $table = ConvertTo-RecordTable -Records $FxRecords
    $slots = [ordered]@{}
    foreach ($slot in $script:AL_FX_SLOTS) {
        $record = $table[$slot.value_name]
        $clsids = @(Get-RegistryRecordClsids -Record $record)
        if ($clsids.Count -gt 0) { $slots[$slot.label] = ($clsids -join '; ') }
        else { $slots[$slot.label] = $null }
    }
    $occupied = @()
    foreach ($name in ($table.Keys | Sort-Object)) {
        $match = [regex]::Match([string]$name, '^\{d04e05a6-594b-4fb6-a80d-01af5eed7d1d\},(\d+)$', [System.Text.RegularExpressions.RegexOptions]::IgnoreCase)
        if (-not $match.Success) { continue }
        $pidValue = [int]$match.Groups[1].Value
        if ($script:AL_VENDOR_FX_PIDS -notcontains $pidValue) { continue }
        $record = $table[$name]
        $clsids = @(Get-RegistryRecordClsids -Record $record)
        if ($clsids.Count -eq 0) { continue }
        $occupied += [ordered]@{ name = [string]$name; pid = $pidValue; clsids = $clsids }
    }
    return [ordered]@{
        target_slots            = $slots
        occupied_vendor_fx      = $occupied
        has_any_vendor_fx       = ($occupied.Count -gt 0)
    }
}

function Get-AudioEndpointInventory {
    param([switch]$IncludeRawValues)
    $pnpNames = @{}
    try {
        foreach ($device in @(Get-PnpDevice -Class AudioEndpoint -ErrorAction Stop)) {
            if ($device.InstanceId) { $pnpNames[$device.InstanceId.ToUpperInvariant()] = [string]$device.FriendlyName }
        }
    } catch {
        $pnpNames = @{}
    }
    $endpoints = @()
    foreach ($flow in @('Render', 'Capture')) {
        $rootPath = "$script:AL_MMDEVICES_AUDIO\$flow"
        $rootKey = $null
        try {
            $rootKey = [Microsoft.Win32.Registry]::LocalMachine.OpenSubKey($rootPath, $false)
        } catch {
            $rootKey = $null
        }
        if ($null -eq $rootKey) { continue }
        try {
            $guidKeys = @($rootKey.GetSubKeyNames()) | Sort-Object
            foreach ($guidKeyRaw in $guidKeys) {
                if ($guidKeyRaw -notmatch '^\{[0-9a-fA-F-]{36}\}$') { continue }
                $guidKey = $guidKeyRaw.ToLowerInvariant()
                $endpointPath = "$rootPath\$guidKey"
                $state = Get-RegistryDwordValue -KeyPath $endpointPath -Name 'DeviceState'
                $propRecords = Get-RegistryValueRecords -KeyPath "$endpointPath\Properties"
                $fxKeyExists = Test-LocalMachineKeyExists -KeyPath "$endpointPath\FxProperties"
                $fxRecords = $null
                if ($fxKeyExists) { $fxRecords = @(Get-RegistryValueRecords -KeyPath "$endpointPath\FxProperties") }
                $propTable = ConvertTo-RecordTable -Records $propRecords

                $name = '(未知)'
                $nameRecord = $propTable[$script:AL_PROP_FRIENDLY_NAME]
                if ($null -ne $nameRecord -and [string]$nameRecord.kind -eq 'string') { $name = [string]$nameRecord.data }
                $deviceDesc = $null
                $descRecord = $propTable[$script:AL_PROP_DEVICE_DESC]
                if ($null -ne $descRecord -and [string]$descRecord.kind -eq 'string') { $deviceDesc = [string]$descRecord.data }
                $formFactor = $null
                $ffRecord = $propTable[$script:AL_PROP_FORM_FACTOR]
                if ($null -ne $ffRecord -and ([string]$ffRecord.kind -eq 'dword' -or [string]$ffRecord.kind -eq 'qword')) { $formFactor = [int]$ffRecord.data }
                $mixFormat = $null
                $formatRecord = $propTable[$script:AL_PROP_DEVICE_FORMAT]
                if ($null -ne $formatRecord -and [string]$formatRecord.kind -eq 'binary') {
                    $mixFormat = ConvertFrom-AudioFormatBlob -Bytes ([byte[]]@($formatRecord.data))
                }
                $prefix = '{0.0.0.00000000}'
                if ($flow -eq 'Capture') { $prefix = '{0.0.1.00000000}' }
                $fullId = "$prefix.$guidKey"
                $pnpId = ('SWD\MMDEVAPI\' + $prefix + '.' + $guidKey).ToUpperInvariant()
                $pnpName = $null
                if ($pnpNames.ContainsKey($pnpId)) { $pnpName = $pnpNames[$pnpId] }

                $stateLow = 0
                $stateName = 'Unknown'
                if ($null -ne $state) {
                    $stateLow = [int]($state -band 0xFF)
                    switch ($stateLow) {
                        1 { $stateName = 'Active' }
                        2 { $stateName = 'Disabled' }
                        4 { $stateName = 'NotPresent' }
                        8 { $stateName = 'Unplugged' }
                        default { $stateName = "State-$stateLow" }
                    }
                }
                $isActive = ($null -ne $state) -and (($state -band 1) -eq 1)
                $fxSummary = Get-FxAssociationSummary -FxRecords $fxRecords

                $entry = [ordered]@{
                    flow                = $flow
                    full_id             = $fullId
                    guid_key            = $guidKey
                    name                = $name
                    device_desc         = $deviceDesc
                    form_factor         = $formFactor
                    state               = $state
                    state_name          = $stateName
                    is_active           = [bool]$isActive
                    pnp_present         = $pnpNames.ContainsKey($pnpId)
                    pnp_friendly_name   = $pnpName
                    mix_format          = $mixFormat
                    fx_key_exists       = [bool]$fxKeyExists
                    fx_summary          = $fxSummary
                    fx_registry_path    = "HKLM\$endpointPath\FxProperties"
                    properties_registry_path = "HKLM\$endpointPath\Properties"
                }
                if ($IncludeRawValues) {
                    $entry['properties_records'] = @($propRecords)
                    $entry['fx_records'] = @($fxRecords)
                }
                $endpoints += $entry
            }
        } finally {
            $rootKey.Close()
        }
    }
    return $endpoints
}

# ---------------------------------------------------------------------------
# CLSID 占用、系统签名策略、音频服务、事件日志
# ---------------------------------------------------------------------------

function Get-ClsidRegistrationReport {
    param([string]$ClsidBraced = $script:AL_CLSID_BRACED)
    $entries = @()
    $machinePaths = @(
        "SOFTWARE\Classes\CLSID\$ClsidBraced",
        "SOFTWARE\Classes\WOW6432Node\CLSID\$ClsidBraced",
        "SOFTWARE\WOW6432Node\Classes\CLSID\$ClsidBraced"
    )
    foreach ($path in $machinePaths) {
        $key = $null
        try { $key = [Microsoft.Win32.Registry]::LocalMachine.OpenSubKey($path, $false) } catch { $key = $null }
        if ($null -eq $key) { continue }
        try {
            $default = $key.GetValue('', $null)
            $inproc = $null
            $inprocKey = $key.OpenSubKey('InprocServer32', $false)
            if ($null -ne $inprocKey) {
                $inproc = $inprocKey.GetValue('', $null)
                $inprocKey.Close()
            }
            $entries += [ordered]@{
                hive             = 'HKLM'
                key             = "HKLM\$path"
                default_value   = if ($null -eq $default) { $null } else { [string]$default }
                inproc_server32 = if ($null -eq $inproc) { $null } else { [string]$inproc }
            }
        } finally {
            $key.Close()
        }
    }
    $userPath = "SOFTWARE\Classes\CLSID\$ClsidBraced"
    $userKey = $null
    try { $userKey = [Microsoft.Win32.Registry]::CurrentUser.OpenSubKey($userPath, $false) } catch { $userKey = $null }
    if ($null -ne $userKey) {
        try {
            $default = $userKey.GetValue('', $null)
            $inproc = $null
            $inprocKey = $userKey.OpenSubKey('InprocServer32', $false)
            if ($null -ne $inprocKey) {
                $inproc = $inprocKey.GetValue('', $null)
                $inprocKey.Close()
            }
            $entries += [ordered]@{
                hive             = 'HKCU'
                key             = "HKCU\$userPath"
                default_value   = if ($null -eq $default) { $null } else { [string]$default }
                inproc_server32 = if ($null -eq $inproc) { $null } else { [string]$inproc }
            }
        } finally {
            $userKey.Close()
        }
    }
    return [ordered]@{
        clsid    = $ClsidBraced
        occupied = ($entries.Count -gt 0)
        entries  = $entries
    }
}

function Get-SigningPolicyInfo {
    $systemStartOptions = ''
    $key = $null
    try { $key = [Microsoft.Win32.Registry]::LocalMachine.OpenSubKey('SYSTEM\CurrentControlSet\Control', $false) } catch { $key = $null }
    if ($null -ne $key) {
        try { $systemStartOptions = [string]$key.GetValue('SystemStartOptions', '') } finally { $key.Close() }
    }
    $codeIntegrity = [ordered]@{}
    foreach ($name in @('VerifiedAndReputablePolicyState', 'EmodePolicyRequired', 'SkuPolicyRequired')) {
        $codeIntegrity[$name] = Get-RegistryDwordValue -KeyPath 'SYSTEM\CurrentControlSet\Control\CI\Policy' -Name $name
    }
    $secureBoot = $null
    try {
        $secureBoot = [bool](Confirm-SecureBootUEFI -ErrorAction Stop)
    } catch {
        $secureBoot = $null
    }
    $deviceGuard = [ordered]@{}
    try {
        $dg = Get-CimInstance -Namespace 'root\Microsoft\Windows\DeviceGuard' -ClassName Win32_DeviceGuard -ErrorAction Stop
        $deviceGuard['VirtualizationBasedSecurityStatus'] = $dg.VirtualizationBasedSecurityStatus
        $deviceGuard['SecurityServicesRunning'] = @($dg.SecurityServicesRunning)
    } catch {
        $deviceGuard = $null
    }
    return [ordered]@{
        system_start_options      = $systemStartOptions
        test_signing_detected     = ($systemStartOptions -match '(?i)\bTESTSIGNING\b')
        no_integrity_detected     = ($systemStartOptions -match '(?i)\bNOINTEGRITYCHECKS\b')
        code_integrity_policy     = $codeIntegrity
        secure_boot               = $secureBoot
        device_guard              = $deviceGuard
    }
}

function Get-AudioServiceInfo {
    $info = [ordered]@{ audiodg_running = $false; audiodg = @(); services = @() }
    foreach ($process in @(Get-Process -Name 'audiodg' -ErrorAction SilentlyContinue)) {
        $info.audiodg_running = $true
        $startTime = $null
        try { $startTime = $process.StartTime.ToString('u') } catch { $startTime = $null }
        $info.audiodg += [ordered]@{ id = $process.Id; start_time = $startTime }
    }
    foreach ($name in @('Audiosrv', 'AudioEndpointBuilder')) {
        $service = Get-Service -Name $name -ErrorAction SilentlyContinue
        if ($null -ne $service) {
            $info.services += [ordered]@{ name = $name; status = [string]$service.Status; start_type = [string]$service.StartType }
        } else {
            $info.services += [ordered]@{ name = $name; status = 'Missing'; start_type = $null }
        }
    }
    return $info
}

function Get-EventLogReadability {
    $result = [ordered]@{ readable = $false; log = 'System'; latest_time = $null; error = $null }
    try {
        $event = Get-WinEvent -LogName System -MaxEvents 1 -ErrorAction Stop
        $result.readable = $true
        $result.latest_time = $event.TimeCreated.ToString('u')
    } catch {
        $result.error = $_.Exception.Message
    }
    return $result
}

function Get-EnvironmentSnapshot {
    $identity = [Security.Principal.WindowsIdentity]::GetCurrent()
    $os = $null
    try { $os = Get-CimInstance Win32_OperatingSystem -ErrorAction Stop } catch { $os = $null }
    $build = $null
    $caption = $null
    $version = $null
    if ($null -ne $os) {
        $caption = [string]$os.Caption
        $version = [string]$os.Version
        if ($os.BuildNumber) { $build = [int]$os.BuildNumber }
    }
    $executionPolicy = $null
    try { $executionPolicy = [string](Get-ExecutionPolicy -Scope Process) } catch { $executionPolicy = $null }
    return [ordered]@{
        computer_name      = [string]$env:COMPUTERNAME
        user               = [string]$identity.Name
        is_administrator   = [bool](Test-IsAdministrator)
        powershell_version = [string]$PSVersionTable.PSVersion
        os_caption         = $caption
        os_version         = $version
        os_build           = $build
        execution_policy   = $executionPolicy
        process_arch       = [string]$env:PROCESSOR_ARCHITECTURE
    }
}
