#!/usr/bin/env pwsh
<#
.SYNOPSIS
  Registers the hidden task that reads the proxy's Claude account shares every 15 minutes and raises the alerts.
.DESCRIPTION
  scripts/quota-guard.mjs reads each Claude account the proxy serves (weekly share, Fable share, reset tickets) through the quota
  launcher, appends one log line and warns before the accounts run dry; on an account hold it moves that account to the bottom of the
  proxy's priorities, except an account the profile's cliProxyApi.keepInRotation names, and it never turns an account off. The task
  runs an installed copy with launchers/cli-proxy-api-quota.cmd copied beside it, hidden, on the quarter hours, keeping its state in
  the folder tasks.quotaGuard.dir names, reading the auth folder the profile's cliProxyApi.authDir names and passing one --keep per
  keepInRotation account. -Check verifies the task and the installed copies without writing.
#>
[CmdletBinding()]
param([switch]$Check, [string]$DataRoot)

$ErrorActionPreference = 'Stop'
. (Join-Path $PSScriptRoot 'common.ps1')
if ($DataRoot) { Set-DataRoot $DataRoot }
$manifest = Get-ProfileManifest
$spec = (Get-ProductManifest).tasks.quotaGuard
if (-not $IsWindows) { Write-Output 'the quota guard reads through the Windows quota launcher; on macOS and Linux run launchers/cli-proxy-api-quota.command by hand'; return }
$runner = Expand-Token $spec.runner $manifest
$dir = Expand-Token $spec.dir $manifest
$log = Expand-Token $spec.log $manifest
if (-not $Check -and -not (Test-UserEnvWrite $runner)) { throw 'refusing to register a user task for another home or a temporary action' }
if (-not $manifest.cliProxyApi) { Write-Output 'PASS: the profile runs no proxy, so no quota guard is needed'; return }
$authDir = [string]$manifest.cliProxyApi.authDir
if (-not $authDir) { $authDir = '~/.cli-proxy-api' }
if ($authDir.StartsWith('~')) { $authDir = Join-Path (Get-LocalHome) $authDir.Substring(1).TrimStart('/', '\') }
# The accounts a hold never takes out of the proxy rotation, from the profile, so the task's own arguments carry them.
$keepProperty = $manifest.cliProxyApi.PSObject.Properties['keepInRotation']
$keep = if ($keepProperty) { (@($keepProperty.Value) | ForEach-Object { " --keep '" + $_ + "'" }) -join '' } else { '' }
$conhost = Join-Path $env:WINDIR 'System32\conhost.exe'
$pwsh = Join-Path $PSHOME 'pwsh.exe'
$node = (Get-Command node -CommandType Application | Select-Object -First 1).Source
$command = "& '" + $node + "' '" + $runner + "' --dir '" + $dir + "' --auth-dir '" + $authDir + "'" + $keep + " *> '" + $log + "'"
$arguments = '--headless "' + $pwsh + '" -NoProfile -NonInteractive -Command "' + $command + '"'
$source = Join-Path $PSScriptRoot 'quota-guard.mjs'
$launcherSource = Join-Path (Split-Path -Parent $PSScriptRoot) 'launchers\cli-proxy-api-quota.cmd'
$launcher = Join-Path (Split-Path -Parent $runner) 'cli-proxy-api-quota.cmd'
$step = [int]$spec.minutes

function Test-QuotaGuardTask($Task) {
    $actions = @($Task.Actions)
    $period = 'PT' + $step + 'M'
    $timed = @(@($Task.Triggers) | Where-Object { $_.CimClass.CimClassName -eq 'MSFT_TaskTimeTrigger' -and $_.Repetition.Interval -eq $period -and ([datetime]$_.StartBoundary).Minute % $step -eq 0 }).Count -eq 1
    return ($actions.Count -eq 1 -and $actions[0].Execute -eq $conhost -and $actions[0].Arguments -eq $arguments -and $timed -and $Task.Settings.Hidden)
}

$task = Get-ScheduledTask -TaskName $spec.taskName -TaskPath $spec.taskPath -ErrorAction SilentlyContinue
if (-not $Check) {
    New-Item -ItemType Directory -Path (Split-Path -Parent $runner) -Force | Out-Null
    New-Item -ItemType Directory -Path $dir -Force | Out-Null
    $null = Copy-FileIfChanged -Source $source -Destination $runner
    $null = Copy-FileIfChanged -Source $launcherSource -Destination $launcher
    if (-not $task -or -not (Test-QuotaGuardTask $task)) {
        $principal = New-ScheduledTaskPrincipal -UserId ([Security.Principal.WindowsIdentity]::GetCurrent().Name) -LogonType Interactive -RunLevel Limited
        # The first run is the next quarter-hour mark, and every run after it lands on one.
        $now = Get-Date
        $start = $now.Date.AddHours($now.Hour).AddMinutes([math]::Ceiling(($now.Minute + 1) / $step) * $step)
        $trigger = New-ScheduledTaskTrigger -Once -At $start -RepetitionInterval (New-TimeSpan -Minutes $step)
        $settings = New-ScheduledTaskSettingsSet -Hidden -MultipleInstances IgnoreNew -StartWhenAvailable -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -ExecutionTimeLimit (New-TimeSpan -Minutes 5)
        $action = New-ScheduledTaskAction -Execute $conhost -Argument $arguments
        Register-ScheduledTask -TaskName $spec.taskName -TaskPath $spec.taskPath -Action $action -Principal $principal -Trigger $trigger -Settings $settings -Force | Out-Null
    }
}
$task = Get-ScheduledTask -TaskName $spec.taskName -TaskPath $spec.taskPath -ErrorAction SilentlyContinue
if (-not $task) { throw 'quota guard task is not registered; run scripts/repair-quota-guard-task.ps1' }
if (-not (Test-QuotaGuardTask $task)) { throw ('quota guard task differs from its contract (hidden, every ' + $step + ' minutes on the quarter hours, installed guard, the profile auth folder and keepInRotation accounts)') }
foreach ($pair in @(@($runner, $source), @($launcher, $launcherSource))) {
    if (-not (Test-Path -LiteralPath $pair[0])) { throw ('not installed: ' + $pair[0]) }
    if ((Get-FileHash -LiteralPath $pair[0]).Hash -ne (Get-FileHash -LiteralPath $pair[1]).Hash) { throw ('installed copy differs from its source: ' + $pair[0]) }
}
Write-Output 'PASS: quota guard task, its quarter-hour runs, the installed guard and the quota launcher beside it'
