# Installs agenv from this release-candidate folder with Windows PowerShell 5.1, which every Windows
# 10 and 11 has: every file is checked against SHA256SUMS before anything is written, the binary is
# copied beside the target, checked again, and only then moved over the installed one, so a changed,
# truncated or missing file leaves an existing install exactly as it was.
#   powershell -NoProfile -ExecutionPolicy Bypass -File install.ps1 [-Target <dir>]
param([string]$Target = (Join-Path $env:LOCALAPPDATA 'Programs\agenv'))
$ErrorActionPreference = 'Stop'
$here = $PSScriptRoot
$lines = @(Get-Content -LiteralPath (Join-Path $here 'SHA256SUMS') | Where-Object { $_ })
$bad = @()
foreach ($line in $lines) {
  $hash, $file = $line -split '  ', 2
  $path = Join-Path $here $file
  if (-not (Test-Path -LiteralPath $path)) { $bad += "$file is missing"; continue }
  if ((Get-FileHash -LiteralPath $path -Algorithm SHA256).Hash.ToLower() -ne $hash) { $bad += "$file changed" }
}
if ($bad.Count) { [Console]::Error.WriteLine('agenv: the candidate does not match its SHA256SUMS (' + ($bad -join ', ') + '); nothing was installed'); exit 5 }
$entry = $lines | Where-Object { $_.EndsWith('  win-x64/agenv.exe') } | Select-Object -First 1
if (-not $entry) { [Console]::Error.WriteLine('agenv: SHA256SUMS names no win-x64 binary; nothing was installed'); exit 5 }
$want = ($entry -split '  ', 2)[0]
New-Item -ItemType Directory -Force -Path $Target | Out-Null
$tmp = Join-Path $Target ('.agenv.new.' + $PID + '.exe')
Copy-Item -LiteralPath (Join-Path $here 'win-x64\agenv.exe') -Destination $tmp
if ((Get-FileHash -LiteralPath $tmp -Algorithm SHA256).Hash.ToLower() -ne $want) { Remove-Item -LiteralPath $tmp; [Console]::Error.WriteLine('agenv: the copy does not match SHA256SUMS; nothing was installed'); exit 5 }
Move-Item -LiteralPath $tmp -Destination (Join-Path $Target 'agenv.exe') -Force
'installed ' + (Join-Path $Target 'agenv.exe') + ' ' + $want
