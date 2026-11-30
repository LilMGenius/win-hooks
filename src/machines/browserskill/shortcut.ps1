# Places a desktop shortcut that opens Chrome on the extension's store page, so the owner's one hand is a double click and two presses.
$ErrorActionPreference = 'Stop'
$chrome = $null
foreach ($key in 'HKLM:\SOFTWARE\Microsoft\Windows\CurrentVersion\App Paths\chrome.exe', 'HKCU:\SOFTWARE\Microsoft\Windows\CurrentVersion\App Paths\chrome.exe') {
  $found = (Get-ItemProperty -Path $key -ErrorAction SilentlyContinue).'(default)'
  if ($found -and (Test-Path -LiteralPath $found)) { $chrome = $found; break }
}
if (-not $chrome) { Write-Host '@@agenv-bsk shortcut none'; exit 0 }
$link = Join-Path ([Environment]::GetFolderPath('Desktop')) '__SHORTCUT__.lnk'
$shell = New-Object -ComObject WScript.Shell
$s = $shell.CreateShortcut($link)
$s.TargetPath = $chrome
$s.Arguments = '__STORE__'
$s.Save()
Write-Host '@@agenv-bsk shortcut placed'
