# Agent work starts automation browsers (chrome-headless-shell.exe) in parallel with gates, tests and
# workers; at normal priority they take every core, and the 5 to 20 s hooks of every coding-agent host on
# the machine time out (measured 2026-11-19: processor queue 40 to 94 on 16 cores while a gate run held
# eight cores in headless shells). Windows applies an image's Image File Execution Options PerfOptions to
# every process started from that image name, so CpuPriorityClass 5 (below normal) and IoPriority 1 (low)
# keep each later launch from starving interactive work without touching the founder's own Chrome.
# Get-BrowserPriorityState reads the machine; Get-BrowserPriorityFindings judges a state, so the
# judgement is testable with planted states (browser-priority.test.ps1).

$script:BrowserPriorityKey = 'HKLM:\SOFTWARE\Microsoft\Windows NT\CurrentVersion\Image File Execution Options\chrome-headless-shell.exe\PerfOptions'
$script:BrowserPriorityRepair = 'elevated: reg add "HKLM\SOFTWARE\Microsoft\Windows NT\CurrentVersion\Image File Execution Options\chrome-headless-shell.exe\PerfOptions" /t REG_DWORD /f with /v CpuPriorityClass /d 5 and /v IoPriority /d 1'

function Get-BrowserPriorityState {
    $perf = Get-ItemProperty -LiteralPath $script:BrowserPriorityKey -ErrorAction SilentlyContinue
    $read = { param($name) if ($perf -and $perf.PSObject.Properties[$name]) { [int]$perf.$name } else { $null } }
    [pscustomobject]@{
        CpuPriorityClass = & $read 'CpuPriorityClass'
        IoPriority       = & $read 'IoPriority'
    }
}

# Returns the reasons a new automation browser would start at a priority that competes with interactive
# work; empty means the setting holds.
function Get-BrowserPriorityFindings {
    param([Parameter(Mandatory)] $State)
    $show = { param($v) if ($null -eq $v) { 'unset' } else { "$v" } }
    $findings = @()
    if ($State.CpuPriorityClass -ne 5) { $findings += ('CpuPriorityClass is ' + (& $show $State.CpuPriorityClass) + ', expected 5 (below normal)') }
    if ($State.IoPriority -ne 1) { $findings += ('IoPriority is ' + (& $show $State.IoPriority) + ', expected 1 (low)') }
    $findings
}
