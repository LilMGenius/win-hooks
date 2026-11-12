# Planted states for the Windows Update restart guard: each violation must yield a finding and the
# guarded state none, so the Live check cannot pass on a machine that can still restart unattended.
$ErrorActionPreference = 'Stop'
. (Join-Path $PSScriptRoot 'restart-guard.ps1')
function New-State([hashtable]$Change) {
    $s = [ordered]@{ NoAutoUpdate = 0; AUOptions = 4; NoAutoRebootWithLoggedOnUsers = 1; RebootRequired = $false; ServicingRebootPending = $false }
    foreach ($k in $Change.Keys) { $s[$k] = $Change[$k] }
    [pscustomobject]$s
}
$cases = @(
    @{ Name = 'guarded'; Change = @{}; Findings = 0; Pending = 0 },
    @{ Name = 'policy key absent'; Change = @{ NoAutoUpdate = $null; AUOptions = $null; NoAutoRebootWithLoggedOnUsers = $null }; Findings = 2; Pending = 0 },
    @{ Name = 'restart guard off'; Change = @{ NoAutoRebootWithLoggedOnUsers = 0 }; Findings = 1; Pending = 0 },
    @{ Name = 'notify-only install'; Change = @{ AUOptions = 3 }; Findings = 1; Pending = 0 },
    @{ Name = 'updates turned off'; Change = @{ NoAutoUpdate = 1 }; Findings = 1; Pending = 0 },
    @{ Name = 'guarded with a pending reboot'; Change = @{ RebootRequired = $true; ServicingRebootPending = $true }; Findings = 0; Pending = 2 }
)
$failed = 0
foreach ($c in $cases) {
    $state = New-State $c.Change
    $f = @(Get-RestartGuardFindings -State $state)
    $p = @(Get-RestartGuardPending -State $state)
    if ($f.Count -ne $c.Findings -or $p.Count -ne $c.Pending) {
        $failed++
        Write-Output ('FAIL: {0}: findings {1} (want {2}), pending {3} (want {4}) {5}' -f $c.Name, $f.Count, $c.Findings, $p.Count, $c.Pending, ($f -join '; '))
    } else { Write-Output ('PASS: ' + $c.Name) }
}
if ($failed) { exit 1 }
