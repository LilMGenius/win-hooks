# Reads back what the kit set up: the daemon answers with the CLI's version on the pinned port. Browsers stay empty until the owner turns the extension on.
$ErrorActionPreference = 'Stop'
$env:Path = "$env:USERPROFILE\.local\bin;$env:Path"
$env:BSK_HOME = Join-Path $env:USERPROFILE '.bsk'
$status = $null
for ($i = 0; $i -lt __TRIES__ -and -not $status; $i++) {
  try { $status = (& bsk status --json) -join "`n" | ConvertFrom-Json } catch { Start-Sleep -Seconds 1 }
}
if (-not $status) { Write-Host 'The daemon did not answer bsk status --json.'; exit 1 }
$cli = ((& bsk --version) -join ' ')
if ($cli -notmatch [regex]::Escape([string]$status.daemon_version)) { Write-Host ('The daemon runs ' + $status.daemon_version + ' but the command line says "' + $cli + '".'); exit 1 }
if ([string]$status.ws_port -ne '__PORT__') { Write-Host ('The daemon listens on ' + $status.ws_port + ', not __PORT__.'); exit 1 }
Write-Host ('@@agenv-bsk status ' + (@{ daemon_version = $status.daemon_version; ws_port = $status.ws_port; browsers = @($status.browsers).Count } | ConvertTo-Json -Compress))
