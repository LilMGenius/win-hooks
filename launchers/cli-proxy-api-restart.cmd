@echo off
title cli-proxy-api-restart
rem Restarts the agenv-cli-proxy-api task. CPA keeps quota cooldowns in memory, so after a quota
rem reset its credentials stay "cooling down" until the process restarts. The PowerShell after the
rem marker line below runs from this file's own bytes, so a Desktop hardlink needs no second file.
set "PS=powershell"
where pwsh >nul 2>&1 && set "PS=pwsh"
%PS% -NoProfile -ExecutionPolicy Bypass -Command "$s = [IO.File]::ReadAllText('%~f0'); Invoke-Expression $s.Substring($s.LastIndexOf('#' + 'PS') + 3)"
set "status=%errorlevel%"
echo.
pause
exit /b %status%
#PS
$task = '\agenv-cli-proxy-api'
$cpaHome = [Environment]::GetEnvironmentVariable('CLI_PROXY_API_HOME', 'User')
if (-not $cpaHome) { $cpaHome = $env:CLI_PROXY_API_HOME }
if (-not $cpaHome) { Write-Host 'CLI_PROXY_API_HOME is not set. Run the bootstrap first.'; exit 1 }
$exe = Join-Path $cpaHome 'cli-proxy-api.exe'
$port = 8317
$line = Select-String -LiteralPath (Join-Path $cpaHome 'config.yaml') -Pattern '^port:\s*(\d+)' -ErrorAction SilentlyContinue | Select-Object -First 1
if ($line) { $port = [int]$line.Matches[0].Groups[1].Value }
# Every release folder beside CLI_PROXY_API_HOME is ours: an update moves the home to the new release
# before the restart, so the process to stop still runs from the previous one.
$releaseRoot = Split-Path -Parent $cpaHome
function Test-OwnRelease([string]$Path) { $Path -and (Split-Path -Leaf $Path) -ieq 'cli-proxy-api.exe' -and (Split-Path -Leaf (Split-Path -Parent $Path)) -like 'CLIProxyAPI_*' -and (Split-Path -Parent (Split-Path -Parent $Path)) -ieq $releaseRoot }
function Get-Holders { @(Get-NetTCPConnection -LocalPort $port -State Listen -ErrorAction SilentlyContinue | ForEach-Object { Get-CimInstance Win32_Process -Filter "ProcessId=$($_.OwningProcess)" }) }

# Only our own releases are stopped; another program on the port is reported.
$foreign = @(Get-Holders | Where-Object { -not (Test-OwnRelease $_.ExecutablePath) })
if ($foreign.Count) { Write-Host ('Port ' + $port + ' is held by ' + (($foreign | ForEach-Object { 'pid ' + $_.ProcessId + ' ' + $_.ExecutablePath }) -join ', ') + '; left running.'); exit 1 }

Write-Host 'Stopping cli-proxy-api...'
schtasks /End /TN $task 2>&1 | Out-Null
# Ending the task stops its wscript launcher; the proxy it started can outlive it.
Get-CimInstance Win32_Process -Filter "Name='cli-proxy-api.exe'" | Where-Object { Test-OwnRelease $_.ExecutablePath } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }
# The OS releases a killed listener's port a moment later; 10 s covers it with margin.
for ($i = 0; $i -lt 40 -and (Get-Holders).Count; $i++) { Start-Sleep -Milliseconds 250 }
if ((Get-Holders).Count) { Write-Host ('Port ' + $port + ' is still held after 10 s.'); exit 1 }

Write-Host 'Starting the scheduled task...'
schtasks /Run /TN $task 2>&1 | Out-Null
if ($LASTEXITCODE) { Write-Host 'Failed to start the scheduled task.'; exit 1 }
# 30 s matches the start deadline the cli-proxy-api adapter's service operation uses.
for ($i = 0; $i -lt 60 -and -not (Get-Holders).Count; $i++) { Start-Sleep -Milliseconds 500 }
$now = @(Get-Holders | Where-Object { $_.ExecutablePath -ieq $exe })
if (-not $now.Count) { Write-Host ('cli-proxy-api did not listen on ' + $port + ' within 30 s.'); exit 1 }
Write-Host ('cli-proxy-api listens on ' + $port + ' again (pid ' + (($now | ForEach-Object ProcessId) -join ', ') + ').')
exit 0
