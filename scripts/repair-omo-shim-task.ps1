#!/usr/bin/env pwsh
<#
.SYNOPSIS
  Registers the hidden task that re-points omo command shims after the omo plugin cache changes version.
.DESCRIPTION
  Every omo release replaces ~/.codex/plugins/cache/sisyphuslabs/omo/<version> and deletes the old
  directory, while the installer's shims in ~/.local/bin keep naming the old one, so ulw-loop and the other
  CLIs stop resolving until someone runs maintain.ps1 -Scope OmoShims. The task runs that repair at logon
  and at minute 0 of every hour, hidden, from an installed copy of omo-shims.ps1 so a half-edited checkout
  never runs. A healthy run writes no shim. -Check verifies the task and the installed copy without writing.
#>
[CmdletBinding()]
param([switch]$Check)

$ErrorActionPreference = 'Stop'
. (Join-Path $PSScriptRoot 'common.ps1')
$manifest = Get-ProductManifest
$spec = $manifest.tasks.omoShims
if (-not $IsWindows) { Write-Output 'omo command shims are Windows .cmd files; no task on this platform'; return }
$runner = Expand-Token $spec.runner $manifest
$log = Expand-Token $spec.log $manifest
$conhost = Join-Path $env:WINDIR 'System32\conhost.exe'
$pwsh = Join-Path $PSHOME 'pwsh.exe'
$command = ". '" + $runner + "'; Repair-OmoShims -Mode Apply *> '" + $log + "'"
$arguments = '--headless "' + $pwsh + '" -NoProfile -NonInteractive -Command "' + $command + '"'
$source = Join-Path $PSScriptRoot 'omo-shims.ps1'

function Test-OmoShimTask($Task) {
    $actions = @($Task.Actions)
    $triggers = @($Task.Triggers)
    $logon = @($triggers | Where-Object { $_.CimClass.CimClassName -eq 'MSFT_TaskLogonTrigger' }).Count -eq 1
    $hourly = @($triggers | Where-Object { $_.CimClass.CimClassName -eq 'MSFT_TaskTimeTrigger' -and $_.Repetition.Interval -eq 'PT1H' -and ([datetime]$_.StartBoundary).Minute -eq 0 }).Count -eq 1
    return ($actions.Count -eq 1 -and $actions[0].Execute -eq $conhost -and $actions[0].Arguments -eq $arguments -and $logon -and $hourly -and $Task.Settings.Hidden)
}

$task = Get-ScheduledTask -TaskName $spec.taskName -TaskPath $spec.taskPath -ErrorAction SilentlyContinue
if (-not $Check) {
    if (-not (Test-UserEnvWrite $runner)) { throw 'refusing to register a user task for another home or a temporary action' }
    New-Item -ItemType Directory -Path (Split-Path -Parent $runner) -Force | Out-Null
    $null = Copy-FileIfChanged -Source $source -Destination $runner
    if (-not $task -or -not (Test-OmoShimTask $task)) {
        # Registered from objects, not XML, so the principal is the user restoring the machine.
        $principal = New-ScheduledTaskPrincipal -UserId ([Security.Principal.WindowsIdentity]::GetCurrent().Name) -LogonType Interactive -RunLevel Limited
        $hour = (Get-Date).Date.AddHours((Get-Date).Hour + 1)
        $triggers = @(
            (New-ScheduledTaskTrigger -AtLogOn -User $principal.UserId),
            (New-ScheduledTaskTrigger -Once -At $hour -RepetitionInterval (New-TimeSpan -Hours 1))
        )
        $settings = New-ScheduledTaskSettingsSet -Hidden -MultipleInstances IgnoreNew -StartWhenAvailable -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -ExecutionTimeLimit (New-TimeSpan -Minutes 5)
        $action = New-ScheduledTaskAction -Execute $conhost -Argument $arguments
        Register-ScheduledTask -TaskName $spec.taskName -TaskPath $spec.taskPath -Action $action -Principal $principal -Trigger $triggers -Settings $settings -Force | Out-Null
    }
}
$task = Get-ScheduledTask -TaskName $spec.taskName -TaskPath $spec.taskPath -ErrorAction SilentlyContinue
if (-not $task) { throw 'omo shim repair task is not registered; run scripts/repair-omo-shim-task.ps1' }
if (-not (Test-OmoShimTask $task)) { throw 'omo shim repair task differs from its contract (hidden, logon and hourly at minute 0, installed runner)' }
if (-not (Test-Path -LiteralPath $runner)) { throw 'omo shim repair runner is not installed' }
if ((Get-FileHash -LiteralPath $runner).Hash -ne (Get-FileHash -LiteralPath $source).Hash) { throw 'installed omo shim runner differs from scripts/omo-shims.ps1' }
Write-Output 'PASS: omo shim repair task, triggers and installed runner'
