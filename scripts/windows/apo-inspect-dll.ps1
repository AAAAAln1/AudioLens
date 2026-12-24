#requires -Version 5.1
<#
    AudioLens APO 只读静态检查：PE 导出表与 Authenticode 签名。
    由 apo-common.ps1 dot-source；不修改系统。
#>

# ---------------------------------------------------------------------------
# DLL 静态检查（PE 导出表 + Authenticode 签名）
# ---------------------------------------------------------------------------

function Get-PeExportInfo {
    param([Parameter(Mandatory = $true)][string]$Path)
    $result = [ordered]@{
        parsed   = $false
        error    = $null
        machine  = $null
        is_dll   = $false
        exports  = @()
        missing_required = @()
    }
    $stream = $null
    try {
        $stream = [System.IO.File]::Open($Path, [System.IO.FileMode]::Open, [System.IO.FileAccess]::Read, [System.IO.FileShare]::ReadWrite)
        $reader = New-Object System.IO.BinaryReader($stream)
        if ($reader.ReadUInt16() -ne 0x5A4D) { throw '缺少 MZ 头' }
        $stream.Position = 0x3C
        $peOffset = $reader.ReadInt32()
        $stream.Position = $peOffset
        if ($reader.ReadUInt32() -ne 0x00004550) { throw '缺少 PE 签名' }
        $machine = $reader.ReadUInt16()
        $numberOfSections = $reader.ReadUInt16()
        $stream.Position = $peOffset + 4 + 16
        $optionalSize = $reader.ReadUInt16()
        $stream.Position = $peOffset + 4 + 18
        $characteristics = $reader.ReadUInt16()
        $optionalStart = $peOffset + 24
        $stream.Position = $optionalStart
        $magic = $reader.ReadUInt16()
        $dataDirectoryOffset = -1
        if ($magic -eq 0x20B) { $dataDirectoryOffset = $optionalStart + 112 }
        elseif ($magic -eq 0x10B) { $dataDirectoryOffset = $optionalStart + 96 }
        else { throw "未知可选头 magic 0x$($magic.ToString('x'))" }

        $sectionStart = $optionalStart + $optionalSize
        $sections = @()
        for ($i = 0; $i -lt $numberOfSections; $i++) {
            # 每个 IMAGE_SECTION_HEADER 40 字节：Name[8] 之后才是 VirtualSize。
            $stream.Position = $sectionStart + ($i * 40) + 8
            $virtualSize = $reader.ReadUInt32()
            $virtualAddress = $reader.ReadUInt32()
            $sizeOfRawData = $reader.ReadUInt32()
            $pointerToRawData = $reader.ReadUInt32()
            $sections += [pscustomobject]@{
                VirtualSize      = [int64]$virtualSize
                VirtualAddress   = [int64]$virtualAddress
                SizeOfRawData    = [int64]$sizeOfRawData
                PointerToRawData = [int64]$pointerToRawData
            }
        }
        $rvaToOffset = {
            param([int64]$Rva)
            foreach ($section in $sections) {
                $size = [Math]::Max($section.VirtualSize, $section.SizeOfRawData)
                if ($Rva -ge $section.VirtualAddress -and $Rva -lt ($section.VirtualAddress + $size)) {
                    return [int64]($section.PointerToRawData + ($Rva - $section.VirtualAddress))
                }
            }
            return -1
        }

        $stream.Position = $dataDirectoryOffset
        $exportRva = $reader.ReadUInt32()
        $exportSize = $reader.ReadUInt32()
        $exports = @()
        if ($exportRva -ne 0 -and $exportSize -ne 0) {
            $exportOffset = & $rvaToOffset ([int64]$exportRva)
            if ($exportOffset -lt 0) { throw '导出目录 RVA 无法映射到文件偏移' }
            $stream.Position = $exportOffset + 24
            $nameCount = $reader.ReadUInt32()
            $stream.Position = $exportOffset + 32
            $nameTableRva = $reader.ReadUInt32()
            $nameTableOffset = & $rvaToOffset ([int64]$nameTableRva)
            for ($i = 0; $i -lt $nameCount; $i++) {
                $stream.Position = $nameTableOffset + ($i * 4)
                $nameRva = $reader.ReadUInt32()
                $nameOffset = & $rvaToOffset ([int64]$nameRva)
                if ($nameOffset -lt 0) { continue }
                $stream.Position = $nameOffset
                $bytes = New-Object System.Collections.Generic.List[byte]
                while ($true) {
                    $value = $reader.ReadByte()
                    if ($value -eq 0) { break }
                    $bytes.Add($value)
                }
                $exports += [System.Text.Encoding]::ASCII.GetString($bytes.ToArray())
            }
        }
        $exports = @($exports | Sort-Object -Unique)
        $missing = @()
        foreach ($required in $script:AL_REQUIRED_EXPORTS) {
            if ($exports -notcontains $required) { $missing += $required }
        }
        $result.parsed = $true
        $result.machine = ('0x{0:x4}' -f $machine)
        $result['is_dll'] = (($characteristics -band 0x2000) -ne 0)
        $result.exports = $exports
        $result.missing_required = $missing
    } catch {
        $result.error = $_.Exception.Message
    } finally {
        if ($null -ne $stream) { $stream.Dispose() }
    }
    return $result
}

function Get-DllSigningReport {
    param([AllowEmptyString()][string]$Path)
    $report = [ordered]@{
        path              = $Path
        exists            = $false
        length            = $null
        sha256            = $null
        signature_status  = 'Missing'
        signature_message = ''
        signer_subject    = $null
        signer_thumbprint = $null
        signer_not_before = $null
        signer_not_after  = $null
        timestamp_subject = $null
        is_trusted        = $false
        pe                = $null
    }
    if ([string]::IsNullOrWhiteSpace($Path)) { return $report }
    if (-not (Test-Path -LiteralPath $Path -PathType Leaf)) { return $report }
    $report.exists = $true
    $item = Get-Item -LiteralPath $Path
    $report.length = [int64]$item.Length
    try {
        $report.sha256 = (Get-FileHash -LiteralPath $Path -Algorithm SHA256 -ErrorAction Stop).Hash.ToLowerInvariant()
    } catch {
        $report.sha256 = $null
    }
    try {
        $signature = Get-AuthenticodeSignature -LiteralPath $Path -ErrorAction Stop
        $report.signature_status = [string]$signature.Status
        $report.signature_message = [string]$signature.StatusMessage
        if ($null -ne $signature.SignerCertificate) {
            $cert = $signature.SignerCertificate
            $report.signer_subject = [string]$cert.Subject
            $report.signer_thumbprint = [string]$cert.Thumbprint
            $report.signer_not_before = $cert.NotBefore.ToString('u')
            $report.signer_not_after = $cert.NotAfter.ToString('u')
        }
        if ($null -ne $signature.TimeStamperCertificate) {
            $report.timestamp_subject = [string]$signature.TimeStamperCertificate.Subject
        }
        $report.is_trusted = ([string]$signature.Status -eq 'Valid')
    } catch {
        $report.signature_status = 'Error'
        $report.signature_message = $_.Exception.Message
    }
    $report.pe = Get-PeExportInfo -Path $Path
    return $report
}
