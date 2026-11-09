#!/usr/bin/env pwsh
<#
.SYNOPSIS
  Registers the hidden task that keeps checkout skills junctioned into every agent home.
.DESCRIPTION
  A skill written in a checkout (paperthin-dev, ~/Desktop/LilMSkills) is only loadable once a junction
  under ~/.agents/skills and ~/.claude/skills names it, and a link made by hand for each new skill is
  forgotten: backprop shipped in paperthin-dev without one, and a retired skill's link dangled. The
  task runs scripts/link-skills.mjs over the profile's skillLinks.sources with --link-mode junction
  --prune --apply at logon and at minute 0 of every hour, hidden, from an installed copy so a
  half-edited checkout never runs. A run with nothing to change writes nothing. -Check verifies the
  task and the installed copy without writing.
#>
[CmdletBinding()]
param([switch]$Check, [string]$DataRoot)

$ErrorActionPreference = 'Stop'
. (Join-Path $PSScriptRoot 'common.ps1')
if ($DataRoot) { Set-DataRoot $DataRoot }
$manifest = Get-ProfileManifest
$spec = (Get-ProductManifest).tasks.skillLinks
if (-not $IsWindows) { Write-Output 'skill links are Windows junctions here; on macOS and Linux run link-skills.mjs by hand'; return }
$runner = Expand-Token $spec.runner $manifest
$log = Expand-Token $spec.log $manifest
$sources = @($manifest.skillLinks.sources | ForEach-Object { Expand-Token $_ $manifest } | Where-Object { Test-Path -LiteralPath $_ })
$conhost = Join-Path $env:WINDIR 'System32\conhost.exe'
$pwsh = Join-Path $PSHOME 'pwsh.exe'
$node = (Get-Command node -CommandType Application | Select-Object -First 1).Source
$sourceArgs = ($sources | ForEach-Object { "--source '" + $_ + "'" }) -join ' '
# The same shape as the omo shim task, which conhost --headless runs hidden; cmd.exe under it exits 0 without running.
$command = "& '" + $node + "' '" + $runner + "' " + $sourceArgs + " --link-mode junction --prune --apply *> '" + $log + "'"
$arguments = '--headless "' + $pwsh + '" -NoProfile -NonInteractive -Command "' + $command + '"'
$source = Join-Path $PSScriptRoot 'link-skills.mjs'

function Test-SkillLinkTask($Task) {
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
    if (-not $task -or -not (Test-SkillLinkTask $task)) {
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
if (-not $task) { throw 'skill link task is not registered; run scripts/repair-skill-links-task.ps1' }
if (-not (Test-SkillLinkTask $task)) { throw 'skill link task differs from its contract (hidden, logon and hourly at minute 0, installed runner, manifest sources)' }
if (-not (Test-Path -LiteralPath $runner)) { throw 'skill link runner is not installed' }
if ((Get-FileHash -LiteralPath $runner).Hash -ne (Get-FileHash -LiteralPath $source).Hash) { throw 'installed skill link runner differs from scripts/link-skills.mjs' }
Write-Output 'PASS: skill link task, triggers, sources and installed runner'
