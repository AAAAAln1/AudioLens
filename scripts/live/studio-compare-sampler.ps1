param([Parameter(Mandatory)][int]$TargetId, [Parameter(Mandatory)][string]$StopFile)
$ErrorActionPreference = 'Stop'
Set-StrictMode -Version Latest
if (-not [Diagnostics.Stopwatch]::IsHighResolution) { throw 'QPC unavailable' }
$frequency = [Diagnostics.Stopwatch]::Frequency
$target = [Diagnostics.Process]::GetProcessById($TargetId)
try {
    $origin = [Diagnostics.Stopwatch]::GetTimestamp()
    $finished = $false
    do {
        if ($target.HasExited) { throw 'Studio process exited' }
        if ([Diagnostics.Stopwatch]::GetTimestamp() - $origin -gt 60 * $frequency) { throw 'Sampler timeout' }
        $finished = [IO.File]::Exists($StopFile)
        $before = [Diagnostics.Stopwatch]::GetTimestamp()
        $target.Refresh()
        $commit = $target.PrivateMemorySize64
        $after = [Diagnostics.Stopwatch]::GetTimestamp()
        if ($commit -le 0) { throw 'Private commit unavailable' }
        [Console]::WriteLine("$TargetId,$frequency,$before,$after,$commit")
        if (-not $finished) { [Threading.Thread]::Sleep(2) }
    } until ($finished)
} finally {
    $target.Dispose()
}
