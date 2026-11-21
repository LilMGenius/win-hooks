# Planted states for the automation browser priority: each violation must yield a finding and the set
# state none, so the Live check cannot pass on a machine where headless shells start at normal priority.
$ErrorActionPreference = 'Stop'
. (Join-Path $PSScriptRoot 'browser-priority.ps1')
function New-State([hashtable]$Change) {
    $s = [ordered]@{ CpuPriorityClass = 5; IoPriority = 1 }
    foreach ($k in $Change.Keys) { $s[$k] = $Change[$k] }
    [pscustomobject]$s
}
$cases = @(
    @{ Name = 'set'; Change = @{}; Findings = 0 },
    @{ Name = 'key absent'; Change = @{ CpuPriorityClass = $null; IoPriority = $null }; Findings = 2 },
    @{ Name = 'normal cpu priority'; Change = @{ CpuPriorityClass = 2 }; Findings = 1 },
    @{ Name = 'idle cpu priority'; Change = @{ CpuPriorityClass = 1 }; Findings = 1 },
    @{ Name = 'normal io priority'; Change = @{ IoPriority = 2 }; Findings = 1 },
    @{ Name = 'io priority unset'; Change = @{ IoPriority = $null }; Findings = 1 }
)
$failed = 0
foreach ($c in $cases) {
    $f = @(Get-BrowserPriorityFindings -State (New-State $c.Change))
    if ($f.Count -ne $c.Findings) {
        $failed++
        Write-Output ('FAIL: {0}: findings {1} (want {2}) {3}' -f $c.Name, $f.Count, $c.Findings, ($f -join '; '))
    } else { Write-Output ('PASS: ' + $c.Name) }
}
if ($failed) { exit 1 }
