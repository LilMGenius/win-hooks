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
# A new process finds agenv by name: the target joins the user's PATH once, written back in the
# registry's own form (REG_EXPAND_SZ) so variables already in it stay unexpanded, and running
# programs are told the environment changed so the next launch sees it.
$key = [Microsoft.Win32.Registry]::CurrentUser.OpenSubKey('Environment', $true)
$raw = [string]$key.GetValue('Path', '', [Microsoft.Win32.RegistryValueOptions]::DoNotExpandEnvironmentNames)
$parts = @($raw -split ';' | Where-Object { $_ })
$present = $parts | Where-Object { [Environment]::ExpandEnvironmentVariables($_).TrimEnd('\') -ieq $Target.TrimEnd('\') }
if (-not $present) {
  $kind = if ($key.GetValueNames() -contains 'Path') { $key.GetValueKind('Path') } else { [Microsoft.Win32.RegistryValueKind]::ExpandString }
  $key.SetValue('Path', (@($parts) + $Target) -join ';', $kind)
  Add-Type -Namespace AgenvInstall -Name Native -MemberDefinition '[DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern IntPtr SendMessageTimeout(IntPtr hWnd, uint msg, UIntPtr wParam, string lParam, uint flags, uint timeout, out UIntPtr result);'
  $result = [UIntPtr]::Zero
  [AgenvInstall.Native]::SendMessageTimeout([IntPtr]0xffff, 0x1A, [UIntPtr]::Zero, 'Environment', 2, 5000, [ref]$result) | Out-Null
  'added ' + $Target + ' to your PATH; new terminals find agenv by name'
}
$key.Close()

