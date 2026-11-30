# Puts the BrowserSkill command line on this computer at the pinned version, with the project's own installer, as the signed-in user (no elevation).
# The installer reads BSK_VERSION, so the version never differs between computers.
$ErrorActionPreference = 'Stop'
$env:Path = "$env:USERPROFILE\.local\bin;$env:Path"
$have = if (Get-Command bsk -ErrorAction SilentlyContinue) { (& bsk --version) -join ' ' } else { '' }
if ($have -notmatch [regex]::Escape('__VERSION__')) {
  $env:BSK_VERSION = '__VERSION__'
  Invoke-RestMethod -Uri '__INSTALLER__' | Invoke-Expression
  $env:Path = "$env:USERPROFILE\.local\bin;$env:Path"
  $have = (& bsk --version) -join ' '
}
if ($have -notmatch [regex]::Escape('__VERSION__')) { Write-Host ('bsk reports "' + $have + '", not __VERSION__.'); exit 1 }
Write-Host ('@@agenv-bsk cli ' + $have)
