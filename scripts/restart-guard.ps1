# Windows Update restarts a machine on its own outside active hours once it installs an update that
# needs one, ending every agent session left running overnight (measured 2026-11-12: MoUsoCoreWorker.exe
# restarted the capture machine at 07:59 for a cumulative security update while a Codex loop was mid-run).
# Microsoft's documented guard is AUOptions 4 with NoAutoRebootWithLoggedOnUsers 1 under the Windows Update
# AU policy key (https://learn.microsoft.com/en-us/windows/deployment/update/waas-restart); updates still
# download and install, and only the unattended restart waits while a user is signed in.
# Get-RestartGuardState reads the machine; Get-RestartGuardFindings judges a state, so the judgement is
# testable with planted states (restart-guard.test.ps1).

$script:RestartGuardPolicyKey = 'HKLM:\SOFTWARE\Policies\Microsoft\Windows\WindowsUpdate\AU'
$script:RestartGuardRepair = 'elevated: reg add HKLM\SOFTWARE\Policies\Microsoft\Windows\WindowsUpdate\AU /t REG_DWORD /f with /v NoAutoUpdate /d 0, /v AUOptions /d 4 and /v NoAutoRebootWithLoggedOnUsers /d 1'

function Get-RestartGuardState {
    $au = Get-ItemProperty -LiteralPath $script:RestartGuardPolicyKey -ErrorAction SilentlyContinue
    $read = { param($name) if ($au -and $au.PSObject.Properties[$name]) { [int]$au.$name } else { $null } }
    [pscustomobject]@{
        NoAutoUpdate                  = & $read 'NoAutoUpdate'
        AUOptions                     = & $read 'AUOptions'
        NoAutoRebootWithLoggedOnUsers = & $read 'NoAutoRebootWithLoggedOnUsers'
        RebootRequired                = Test-Path -LiteralPath 'HKLM:\SOFTWARE\Microsoft\Windows\CurrentVersion\WindowsUpdate\Auto Update\RebootRequired'
        ServicingRebootPending        = Test-Path -LiteralPath 'HKLM:\SOFTWARE\Microsoft\Windows\CurrentVersion\Component Based Servicing\RebootPending'
    }
}

# Returns the reasons Windows Update may still restart the machine while someone is signed in; empty
# means the guard holds. A pending reboot is not a finding: with the guard in place it waits for the
# person, and Get-RestartGuardPending names it so they can choose the time.
function Get-RestartGuardFindings {
    param([Parameter(Mandatory)] $State)
    $show = { param($v) if ($null -eq $v) { 'unset' } else { "$v" } }
    $findings = @()
    if ($State.NoAutoRebootWithLoggedOnUsers -ne 1) { $findings += ('NoAutoRebootWithLoggedOnUsers is ' + (& $show $State.NoAutoRebootWithLoggedOnUsers) + ', expected 1') }
    if ($State.AUOptions -ne 4) { $findings += ('AUOptions is ' + (& $show $State.AUOptions) + ', expected 4 (the restart guard applies only to scheduled installation)') }
    if ($State.NoAutoUpdate -eq 1) { $findings += 'NoAutoUpdate is 1, which turns automatic updates off; the guard keeps updates on' }
    $findings
}

function Get-RestartGuardPending {
    param([Parameter(Mandatory)] $State)
    $pending = @()
    if ($State.RebootRequired) { $pending += 'Windows Update RebootRequired' }
    if ($State.ServicingRebootPending) { $pending += 'Component Based Servicing RebootPending' }
    $pending
}
