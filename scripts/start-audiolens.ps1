#requires -Version 5.1
<#
    AudioLens 一键启动脚本
    面向不熟悉技术的用户：双击「启动AudioLens.bat」即可完成环境检测、依赖安装、构建、启动与打开界面。
    再次运行只做增量检查；检测到异常时自动修复并重试。
#>
param(
    [switch]$Stop,
    [switch]$NoBrowser
)

$ErrorActionPreference = 'Stop'
try {
    [Console]::OutputEncoding = [System.Text.Encoding]::UTF8
} catch {
}

$Root = Split-Path -Parent $PSScriptRoot
$RuntimeDir = Join-Path $Root '.runtime'
$PidFile = Join-Path $RuntimeDir 'server.pid'
$PortFile = Join-Path $RuntimeDir 'port.txt'
$OutLog = Join-Path $RuntimeDir 'server.log'
$ErrLog = Join-Path $RuntimeDir 'server-error.log'
$InstallLog = Join-Path $RuntimeDir 'install.log'
$BuildLog = Join-Path $RuntimeDir 'build.log'
$DefaultPort = 4173
$MaxPort = 4202
$viteBin = Join-Path $Root 'node_modules\vite\bin\vite.js'

function Write-Banner {
    Write-Host ''
    Write-Host '==============================================' -ForegroundColor Cyan
    Write-Host '          AudioLens  声镜   一键启动          ' -ForegroundColor Cyan
    Write-Host '==============================================' -ForegroundColor Cyan
    Write-Host '  全程自动完成，不需要你做任何设置。' -ForegroundColor Gray
}

function Write-Step([string]$text) {
    Write-Host ''
    Write-Host "[$text]" -ForegroundColor Cyan
}

function Write-Ok([string]$text) {
    Write-Host "  [完成] $text" -ForegroundColor Green
}

function Write-Warn([string]$text) {
    Write-Host "  [提示] $text" -ForegroundColor Yellow
}

function Write-Bad([string]$text) {
    Write-Host "  [失败] $text" -ForegroundColor Red
}

function Wait-Key {
    if ($NoBrowser -or [Console]::IsInputRedirected) {
        return
    }
    Write-Host ''
    Write-Host '  按任意键关闭本窗口。' -ForegroundColor Gray
    try {
        $null = $Host.UI.RawUI.ReadKey('NoEcho,IncludeKeyDown')
    } catch {
        Start-Sleep -Seconds 8
    }
}

function Stop-WithHelp([string]$message, [string]$hint) {
    Write-Bad $message
    if ($hint) {
        Write-Host "  处理办法：$hint" -ForegroundColor Yellow
    }
    Wait-Key
    exit 1
}

function Test-Port([int]$port) {
    $client = New-Object System.Net.Sockets.TcpClient
    try {
        $async = $client.BeginConnect('127.0.0.1', $port, $null, $null)
        if (-not $async.AsyncWaitHandle.WaitOne(300)) {
            return $false
        }
        return $client.Connected
    } catch {
        return $false
    } finally {
        try {
            $client.Close()
        } catch {
        }
    }
}

function Test-Http([string]$url) {
    try {
        $response = Invoke-WebRequest -Uri $url -UseBasicParsing -TimeoutSec 2
        if ($response.StatusCode -ne 200 -or $response.Content -notmatch 'name="audiolens-local-agent"') {
            return $false
        }
        $origin = $url.TrimEnd('/')
        $catalog = Invoke-RestMethod -Uri "$origin/api/agent/models" -Method Post -TimeoutSec 3 `
            -Headers @{ Origin = $origin } -ContentType 'application/json' -Body '{"action":"list"}'
        return ($catalog.storage -eq 'windows' -and $catalog.models -is [array])
    } catch {
        # 目录损坏时仍允许进入工作台，保留原密文并在设置里显示恢复提示。
        return ($_.ErrorDetails.Message -match '"error"\s*:\s*"LOAD"')
    }
}

function Find-Node {
    $candidates = @(
        (Join-Path $Root 'tools\node\node.exe'),
        (Join-Path (Split-Path -Parent $Root) '_tools\node-v22.19.0-win-x64\node.exe'),
        (Join-Path $env:ProgramFiles 'nodejs\node.exe')
    )
    foreach ($item in $candidates) {
        if ($item -and (Test-Path $item)) {
            return $item
        }
    }
    $found = Get-Command node -ErrorAction SilentlyContinue
    if ($found) {
        return $found.Source
    }
    return $null
}

function Find-Npm([string]$nodeExe) {
    $nodeDir = Split-Path -Parent $nodeExe
    $candidate = Join-Path $nodeDir 'npm.cmd'
    if (Test-Path $candidate) {
        return $candidate
    }
    $found = Get-Command npm.cmd -ErrorAction SilentlyContinue
    if ($found) {
        return $found.Source
    }
    return $null
}

function Get-AudioLensPreview {
    if (-not ((Test-Path $PidFile) -and (Test-Path $PortFile))) { return }
    $savedPid = ([string](Get-Content $PidFile -Raw)).Trim()
    $savedPort = ([string](Get-Content $PortFile -Raw)).Trim()
    if ($savedPid -notmatch '^\d{1,9}$' -or $savedPort -notmatch '^\d{4}$' -or
        [int]$savedPort -lt $DefaultPort -or [int]$savedPort -gt $MaxPort) { return }
    # 防止旧 PID 被其他程序复用，必须匹配本项目、预览模式和启动端口。
    $process = Get-CimInstance Win32_Process -Filter "ProcessId=$savedPid AND Name='node.exe'" -ErrorAction SilentlyContinue
    $pattern = '(?:^|["\s])' + [regex]::Escape($viteBin) + '"?\s+preview\s+--host 127\.0\.0\.1 --port ' + $savedPort + ' --strictPort\s*$'
    if ($process -and $process.CommandLine -match $pattern) {
        return [pscustomobject]@{ Id = [int]$savedPid; Port = [int]$savedPort; Started = $process.CreationDate }
    }
}

function Stop-RunningServer {
    $process = Get-AudioLensPreview
    if ($process) {
        Stop-Process -Id $process.Id -Force -ErrorAction SilentlyContinue
        Start-Sleep -Milliseconds 600
    }
    Remove-Item $PidFile -Force -ErrorAction SilentlyContinue
    Remove-Item $PortFile -Force -ErrorAction SilentlyContinue
    return [bool]$process
}

# ---------------- 关闭模式 ----------------
if ($Stop) {
    Write-Banner
    Write-Step '正在关闭 AudioLens'
    if (Stop-RunningServer) {
        Write-Ok '后台服务已关闭。'
    } else {
        Write-Warn '没有找到正在运行的服务，可能已经关闭。'
    }
    Wait-Key
    exit 0
}

# ---------------- 启动模式 ----------------
Write-Banner

Write-Step '第 1 步 / 共 6 步   检查程序是否完整'
$packageJson = Join-Path $Root 'package.json'
$sourceDir = Join-Path $Root 'src'
if (-not (Test-Path $packageJson) -or -not (Test-Path $sourceDir)) {
    Stop-WithHelp '程序文件不完整。' '请确认「启动AudioLens.bat」位于 AudioLens 文件夹内，且整个文件夹未被拆分或删除。'
}
Write-Ok "程序位置正常：$Root"

if (-not (Test-Path $RuntimeDir)) {
    try {
        New-Item -ItemType Directory -Path $RuntimeDir -Force | Out-Null
    } catch {
        Stop-WithHelp '无法在当前文件夹写入临时文件。' '请把整个 AudioLens 文件夹移动到「桌面」或「文档」后再双击运行。'
    }
}

Write-Step '第 2 步 / 共 6 步   检查是否已经在运行'
$preview = Get-AudioLensPreview
if ($preview) {
    Write-Ok '发现本机服务，将检查界面和模型接口是否需要更新。'
} else {
    Write-Ok '当前没有在运行的程序。'
}

Write-Step '第 3 步 / 共 6 步   检查运行环境'
$nodeExe = Find-Node
if (-not $nodeExe) {
    Stop-WithHelp '这台电脑缺少运行环境（Node.js）。' '请连接网络后重新双击本程序；或访问 https://nodejs.org/zh-cn 下载安装后再次双击。'
}
$nodeDir = Split-Path -Parent $nodeExe
$env:Path = "$nodeDir;$env:Path"
Write-Ok "运行环境已就绪：$nodeExe"
Write-Ok '本程序在你的浏览器中运行，不需要 Python，也不需要额外安装 AI 模型。'

$npmExe = Find-Npm $nodeExe
if (-not $npmExe) {
    Stop-WithHelp '运行环境不完整（缺少安装组件 npm）。' '请重新安装 Node.js 后再次双击本程序。'
}

Write-Step '第 4 步 / 共 6 步   准备依赖组件'
$needInstall = $false
if (-not (Test-Path (Join-Path $Root 'node_modules\vue\package.json'))) {
    $needInstall = $true
}
if (-not (Test-Path (Join-Path $Root 'node_modules\vite\bin\vite.js'))) {
    $needInstall = $true
}

if ($needInstall) {
    Write-Host '  首次运行需要安装组件，大约 2 到 5 分钟。' -ForegroundColor Gray
    Write-Host '  安装期间请不要关闭本窗口。' -ForegroundColor Gray
    Push-Location $Root
    $installOk = $false
    $previousPreference = $ErrorActionPreference
    try {
        # npm 会把提示写到 stderr；临时放宽错误偏好，避免 PowerShell 把正常日志当成终止错误。
        $ErrorActionPreference = 'Continue'
        & $npmExe ci --no-audit --no-fund --loglevel=error *> $InstallLog
        if ($LASTEXITCODE -eq 0) {
            $installOk = $true
        }
        if (-not $installOk) {
            Write-Warn '第一次安装没有成功，正在自动重试……'
            & $npmExe install --no-audit --no-fund --loglevel=error *> $InstallLog
            if ($LASTEXITCODE -eq 0) {
                $installOk = $true
            }
        }
        if (-not $installOk) {
            Write-Warn '网络可能不稳定，正在切换到国内镜像重试……'
            & $npmExe install --no-audit --no-fund --loglevel=error --registry=https://registry.npmmirror.com *> $InstallLog
            if ($LASTEXITCODE -eq 0) {
                $installOk = $true
            }
        }
    } catch {
        $installOk = $false
    } finally {
        $ErrorActionPreference = $previousPreference
        Pop-Location
    }
    if (-not $installOk) {
        Stop-WithHelp '组件安装失败。' "请确认已联网后重新双击本程序。详细记录：$InstallLog"
    }
    Write-Ok '依赖组件安装完成。'
} else {
    Write-Ok '依赖组件已就绪，无需重复安装。'
}

Write-Step '第 5 步 / 共 6 步   准备界面文件'
$indexHtml = Join-Path $Root 'dist\index.html'
$needBuild = $false
if (-not (Test-Path $indexHtml)) {
    $needBuild = $true
} else {
    $buildTime = (Get-Item $indexHtml).LastWriteTime
    $watchFiles = @(Get-ChildItem $sourceDir -Recurse -File)
    foreach ($name in 'config', 'public', 'index.html', 'package.json', 'package-lock.json', 'vite.config.ts') {
        $path = Join-Path $Root $name
        if (Test-Path $path -PathType Container) { $watchFiles += Get-ChildItem $path -Recurse -File }
        elseif (Test-Path $path) { $watchFiles += Get-Item $path }
    }
    $latest = $watchFiles | Sort-Object LastWriteTime -Descending | Select-Object -First 1
    if ($latest -and $latest.LastWriteTime -gt $buildTime) {
        $needBuild = $true
    }
}

if ($needBuild) {
    Write-Host '  正在生成界面文件，请稍候……' -ForegroundColor Gray
    Push-Location $Root
    $buildCode = 1
    $previousPreference = $ErrorActionPreference
    try {
        # Vite 的体积提示写入 stderr；临时放宽错误偏好，只以退出码判定构建结果。
        $ErrorActionPreference = 'Continue'
        & $npmExe run build *> $BuildLog
        $buildCode = $LASTEXITCODE
    } catch {
        $buildCode = 1
    } finally {
        $ErrorActionPreference = $previousPreference
        Pop-Location
    }
    if ($buildCode -ne 0 -or -not (Test-Path $indexHtml)) {
        Stop-WithHelp '界面文件生成失败。' "请重新双击本程序自动重试；若仍然失败，请把文件提供给技术支持：$BuildLog"
    }
    Write-Ok '界面文件已生成。'
} else {
    Write-Ok '界面文件已存在，无需重复生成。'
}

Write-Step '第 6 步 / 共 6 步   启动程序并打开界面'
if (-not (Test-Path $viteBin)) {
    Stop-WithHelp '缺少启动组件，程序可能被误删。' '请删除 node_modules 文件夹后重新双击本程序，它会自动重新安装。'
}

$port = $DefaultPort
if ($preview) {
    $savedUrl = "http://127.0.0.1:$($preview.Port)/"
    $gatewayFiles = @(Get-ChildItem $PSScriptRoot -Filter 'agent-*.ts' -File)
    $localExport = Join-Path $PSScriptRoot 'local-export.ts'
    if (Test-Path $localExport) { $gatewayFiles += Get-Item $localExport }
    $gatewayFiles += Get-Item $indexHtml
    $updated = $gatewayFiles | Where-Object { $_.LastWriteTime -gt $preview.Started }
    if (-not $updated -and (Test-Http $savedUrl)) {
        Write-Ok "界面与模型服务均已就绪：$savedUrl"
        if (-not $NoBrowser) { Start-Process $savedUrl; Start-Sleep -Seconds 3 }
        exit 0
    }
    Write-Warn '正在更新本机模型服务。'
    Stop-RunningServer | Out-Null
    if (-not (Test-Port $preview.Port)) { $port = $preview.Port }
}
while ($port -le $MaxPort -and (Test-Port $port)) {
    $port = $port + 1
}
if ($port -gt $MaxPort) {
    Stop-WithHelp '没有可用的网络端口。' '请重启电脑后再次双击本程序。'
}

$url = "http://127.0.0.1:$port/"
$serverPid = 0
$ready = $false

function Start-Server([int]$listenPort) {
    $commandLine = '"' + $nodeExe + '" "' + $viteBin + '" preview --host 127.0.0.1 --port ' + $listenPort + ' --strictPort'
    try {
        $result = Invoke-CimMethod -ClassName Win32_Process -MethodName Create -Arguments @{
            CommandLine      = $commandLine
            CurrentDirectory = $Root
        }
        if ($result.ReturnValue -eq 0 -and $result.ProcessId) {
            return [int]$result.ProcessId
        }
    } catch {
    }
    try {
        $fallback = Start-Process -FilePath $nodeExe -ArgumentList ('"' + $viteBin + '" preview --host 127.0.0.1 --port ' + $listenPort + ' --strictPort') -WorkingDirectory $Root -WindowStyle Hidden -PassThru
        return [int]$fallback.Id
    } catch {
        return 0
    }
}

function Capture-ServerError([int]$listenPort) {
    try {
        $probe = Start-Process -FilePath $nodeExe -ArgumentList @($viteBin, 'preview', '--host', '127.0.0.1', '--port', "$listenPort", '--strictPort') -WorkingDirectory $Root -WindowStyle Hidden -PassThru -RedirectStandardOutput $OutLog -RedirectStandardError $ErrLog
        for ($i = 0; $i -lt 12; $i++) {
            Start-Sleep -Milliseconds 500
            if ($probe.HasExited) {
                break
            }
        }
        if (-not $probe.HasExited) {
            Stop-Process -Id $probe.Id -Force -ErrorAction SilentlyContinue
        }
    } catch {
    }
}

for ($attempt = 1; $attempt -le 2; $attempt++) {
    if ($attempt -eq 2) {
        Write-Warn '第一次启动没有成功，正在自动修复并重试……'
        $viteCache = Join-Path $Root 'node_modules\.vite'
        if (Test-Path $viteCache) {
            Remove-Item $viteCache -Recurse -Force -ErrorAction SilentlyContinue
        }
    }
    $serverPid = Start-Server $port
    if ($serverPid -gt 0) {
        for ($i = 0; $i -lt 60; $i++) {
            Start-Sleep -Milliseconds 500
            if (Test-Http $url) {
                $ready = $true
                break
            }
            $alive = Get-Process -Id $serverPid -ErrorAction SilentlyContinue
            if (-not $alive) {
                break
            }
        }
    }
    if ($ready) {
        break
    }
    if ($serverPid -gt 0) {
        Stop-Process -Id $serverPid -Force -ErrorAction SilentlyContinue
        $serverPid = 0
    }
}

if (-not $ready) {
    Write-Warn '正在收集错误信息……'
    Capture-ServerError $port
    Stop-WithHelp '程序未能启动。' "请重新双击本程序；若仍失败，请把文件提供给技术支持：$ErrLog"
}

$serverPid | Set-Content -Path $PidFile -Encoding ASCII
"$port" | Set-Content -Path $PortFile -Encoding ASCII

Write-Ok "程序已启动：$url"
if ($NoBrowser) { exit 0 }
Write-Host ''
Write-Host '  正在为你打开浏览器界面……' -ForegroundColor Gray
Start-Process $url

Write-Host ''
Write-Host '==============================================' -ForegroundColor Green
Write-Host '  启动完成，可以开始使用了。' -ForegroundColor Green
Write-Host '  关闭本窗口不会影响程序运行。' -ForegroundColor Gray
Write-Host '  如需彻底关闭，请双击「停止AudioLens.bat」。' -ForegroundColor Gray
Write-Host '==============================================' -ForegroundColor Green
Write-Host ''
Write-Host '  本窗口将在 8 秒后自动关闭。' -ForegroundColor Gray
Start-Sleep -Seconds 8
exit 0
