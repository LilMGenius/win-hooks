# Runs the BrowserSkill daemon as a scheduled task of this user, started at logon and now, so it outlives the session that set it up.
# The task name follows the folder it serves: the first 12 hex characters of the SHA-256 of the lowercased BSK_HOME path.
$ErrorActionPreference = 'Stop'
$bskHome = Join-Path $env:USERPROFILE '.bsk'
$sha = [System.Security.Cryptography.SHA256]::Create()
$hash = -join ($sha.ComputeHash([Text.Encoding]::UTF8.GetBytes($bskHome.ToLowerInvariant())) | ForEach-Object { $_.ToString('x2') })
$name = '__TASK__-' + $hash.Substring(0, 12)
$inner = "`$env:Path = `"`$env:USERPROFILE\.local\bin;`$env:Path`"; `$env:BSK_HOME = '" + $bskHome.Replace("'", "''") + "'; bsk daemon start --foreground; exit `$LASTEXITCODE"
$encoded = [Convert]::ToBase64String([Text.Encoding]::Unicode.GetBytes($inner))
$action = New-ScheduledTaskAction -Execute "$env:SystemRoot\System32\conhost.exe" -Argument ('--headless powershell.exe -NoProfile -NonInteractive -EncodedCommand ' + $encoded)
$me = [Security.Principal.WindowsIdentity]::GetCurrent().Name
$trigger = New-ScheduledTaskTrigger -AtLogOn -User $me
$principal = New-ScheduledTaskPrincipal -UserId $me -LogonType Interactive -RunLevel Limited
$settings = New-ScheduledTaskSettingsSet -ExecutionTimeLimit ([TimeSpan]::Zero) -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -MultipleInstances IgnoreNew -StartWhenAvailable
Register-ScheduledTask -TaskName $name -Action $action -Trigger $trigger -Principal $principal -Settings $settings -Force | Out-Null
Start-ScheduledTask -TaskName $name
Write-Host ('@@agenv-bsk task ' + $name)
