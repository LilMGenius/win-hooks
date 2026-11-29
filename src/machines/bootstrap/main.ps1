# agenv machine bootstrap: lets one other computer reach this one over SSH with one dedicated key.
# It turns on the Windows OpenSSH server, opens its port to the local network only, adds the public key below, turns password
# sign-in off, makes PowerShell the SSH shell and keeps this computer awake on mains power. It holds no secret.
$ErrorActionPreference = 'Stop'
if (-not ([Security.Principal.WindowsPrincipal][Security.Principal.WindowsIdentity]::GetCurrent()).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)) { Write-Host 'Open PowerShell as Administrator and paste the line again.' -ForegroundColor Red; return }
if ((Get-WindowsCapability -Online -Name 'OpenSSH.Server*').State -ne 'Installed') { Add-WindowsCapability -Online -Name 'OpenSSH.Server~~~~0.0.1.0' | Out-Null }
Set-Service sshd -StartupType Automatic; Start-Service sshd
Remove-NetFirewallRule -Name '__RULE__' -ErrorAction SilentlyContinue
New-NetFirewallRule -Name '__RULE__' -DisplayName 'agenv runner SSH (local network only)' -Direction Inbound -Protocol TCP -LocalPort 22 -Action Allow -RemoteAddress __REMOTE__ | Out-Null
$key = '__KEY__'
$f = "$env:ProgramData\ssh\administrators_authorized_keys"
#@add-key
icacls $f /inheritance:r /grant '*S-1-5-32-544:F' /grant '*S-1-5-18:F' | Out-Null
$cfg = "$env:ProgramData\ssh\sshd_config"
#@passwords-off
if ($changed) { Restart-Service sshd }
New-ItemProperty -Path 'HKLM:\SOFTWARE\OpenSSH' -Name DefaultShell -Value 'C:\Windows\System32\WindowsPowerShell\v1.0\powershell.exe' -PropertyType String -Force | Out-Null
powercfg /change standby-timeout-ac 0; powercfg /change hibernate-timeout-ac 0
$ip = (Get-NetIPAddress -AddressFamily IPv4 | Where-Object { $_.IPAddress -match '^(10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)' -and $_.InterfaceAlias -notmatch 'vEthernet|WSL|Docker|VirtualBox|vmnet' } | Select-Object -First 1).IPAddress
Write-Host ''
Write-Host ('Done. This computer can now be reached over SSH as ' + $env:USERNAME + ' at ' + $ip + ', from the same network only.') -ForegroundColor Green
