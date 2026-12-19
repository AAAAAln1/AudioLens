[CmdletBinding()]
param([switch]$CheckOnly, [switch]$Verify, [string]$Model)
$ErrorActionPreference = 'Stop'
if ($Verify -and $Model -cnotmatch '\Acustom:[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}\z') {
    throw 'Use -Verify -Model custom:<UUID> with a registered model'
}
if (-not $Verify -and $Model) { throw '-Model requires -Verify' }
$project = Split-Path $PSScriptRoot -Parent
if (-not (Test-Path (Join-Path $project 'dist-product/index.html'))) { throw 'Run npm.cmd run build:product first' }
if (-not (Test-Path (Join-Path $project 'node_modules/tsx/package.json'))) { throw 'Run npm.cmd ci first' }
if ($CheckOnly) {
    if (-not (Test-Path (Join-Path $PSScriptRoot 'serve-agent.ts'))) { throw 'Missing gateway' }
    Write-Output 'Gateway launcher ready'
    exit 0
}
$nodeArgs = @('--import', 'tsx', 'scripts/serve-agent.ts')
if ($Verify) { $nodeArgs += @('--verify', '--model', $Model) }
Push-Location -LiteralPath $project
try {
    & node.exe @nodeArgs
    $exitCode = $LASTEXITCODE
} finally {
    Pop-Location
}
exit $exitCode
