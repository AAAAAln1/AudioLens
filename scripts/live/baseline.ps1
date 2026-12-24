param(
    [Parameter(Mandatory=$true)][ValidatePattern('^[0-9TZ]+-[a-f0-9]{12}-[a-f0-9]+$')][string]$RunId,
    [ValidateRange(1,999)][int]$Attempt = 1
)
$ErrorActionPreference = 'Stop'
$root = (Resolve-Path "$PSScriptRoot\..\..").Path
$sandbox = Join-Path $root "artifacts\live-sandboxes\$RunId\sandbox\AudioLens"
$record = Join-Path $root "artifacts\run\live\$RunId\L00\attempt-$Attempt"
if (!(Test-Path "$record\START.json") -or (Test-Path "$record\commands")) { throw 'Need a new open attempt' }
if (!(Test-Path "$sandbox\tests\fixtures\input\classroom.wav")) { throw 'Missing baseline fixtures' }
if ((node --version) -ne 'v22.19.0') { throw 'Use Node 22.19.0' }
$env:PLAYWRIGHT_SKIP_BROWSER_GC = '1'
$env:NPM_CONFIG_AUDIT = 'false'
$env:NPM_CONFIG_FUND = 'false'
$commands = @('node --version','npm.cmd --version','npm.cmd ci','npm.cmd exec -- playwright install chromium')
$commands += @('lint','format:check','typecheck','agent:typecheck','portable:check','test:unit','test:contract',
    'build','test:e2e','build:product','test:e2e:product','perf','bench','eval:agent','preset:eval','package:windows') |
    ForEach-Object { "npm.cmd run $_" }
$failures = 0
Push-Location -LiteralPath $sandbox
try {
    $index = 0
    foreach ($command in $commands) {
        $index++
        $folder = Join-Path $record ('commands\{0:D2}' -f $index)
        New-Item -ItemType Directory -Path $folder | Out-Null
        $parts = $command.Split(' ')
        $started = [DateTime]::UtcNow.ToString('o')
        $timer = [Diagnostics.Stopwatch]::StartNew()
        # PowerShell 5.1 redirects native stderr as error records, including harmless build progress.
        $ErrorActionPreference = 'Continue'
        & $parts[0] $parts[1..($parts.Length-1)] 2>&1 | Out-File "$folder\output.log" -Encoding utf8
        $code = $LASTEXITCODE
        $ErrorActionPreference = 'Stop'
        $timer.Stop()
        if ($null -eq $code) { throw "Missing exit code for $command" }
        if ($code -ne 0) { $failures++ }
        $meta = [ordered]@{command=$command;exitCode=$code;startedUtc=$started;endedUtc=[DateTime]::UtcNow.ToString('o');
            elapsedMonotonicMs=$timer.Elapsed.TotalMilliseconds;logSha256=(Get-FileHash "$folder\output.log").Hash}
        $meta | ConvertTo-Json | Out-File "$folder\command.json" -Encoding utf8
        Write-Output "$index $command => $code"
        foreach ($kind in @('test','perf','agent','presets')) {
            if (Test-Path "artifacts\$kind") { Copy-Item "artifacts\$kind" -Destination $folder -Recurse }
        }
        if ($command -eq 'npm.cmd run test:unit' -and (Test-Path coverage)) { Copy-Item coverage -Destination $folder -Recurse }
        if ($command -eq 'npm.cmd run package:windows') {
            Get-ChildItem .. -Filter '*.zip' -Recurse -File | Where-Object { $_.Directory.Parent.FullName -eq (Split-Path $sandbox) } |
                ForEach-Object { [pscustomobject]@{name=$_.Name; bytes=$_.Length; sha256=(Get-FileHash $_.FullName).Hash} } |
                ConvertTo-Json | Out-File "$folder\package.json" -Encoding utf8
        }
    }
} finally { Pop-Location }
if ($failures -ne 0) { exit 1 }
