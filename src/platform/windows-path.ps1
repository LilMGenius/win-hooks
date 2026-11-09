# Windows PATH as the registry holds it, and what a fresh user launch resolves from it. Windows
# PowerShell 5.1 syntax only, because a clean guest has nothing newer; src/platform/windows-path.mjs
# runs it locally and the lab sends the same text into guests. Prints one JSON document.
#   -Mode read                              raw user and machine Path, unexpanded, with value kinds
#   -Mode write -Scope User|Machine -Value  store Path as REG_EXPAND_SZ and announce the change
#   -Mode launch -Command NAME              resolve NAME from a process the Task Scheduler starts
#                                           with an environment built from the registry, so the
#                                           caller's own (possibly repaired) PATH is not inherited
param(
  [Parameter(Mandatory)][ValidateSet('read', 'write', 'launch')][string]$Mode,
  [ValidateSet('User', 'Machine')][string]$Scope = 'User',
  [string]$Value,
  [string]$Command,
  [int]$TimeoutSeconds = 60
)
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
$machineKey = 'SYSTEM\CurrentControlSet\Control\Session Manager\Environment'

function Open-EnvKey([string]$scope, [bool]$writable) {
  if ($scope -eq 'User') { return [Microsoft.Win32.Registry]::CurrentUser.OpenSubKey('Environment', $writable) }
  return [Microsoft.Win32.Registry]::LocalMachine.OpenSubKey($machineKey, $writable)
}

function Read-Scope([string]$scope) {
  $k = Open-EnvKey $scope $false
  try {
    if ($null -eq $k -or $null -eq $k.GetValue('Path')) { return @{ value = ''; kind = 'absent' } }
    @{ value = [string]$k.GetValue('Path', '', [Microsoft.Win32.RegistryValueOptions]::DoNotExpandEnvironmentNames); kind = [string]$k.GetValueKind('Path') }
  } finally { if ($k) { $k.Dispose() } }
}

function Send-SettingChange {
  if (-not ('AgenvEnv' -as [type])) {
    Add-Type -Namespace '' -Name AgenvEnv -MemberDefinition '[DllImport("user32.dll", SetLastError = true, CharSet = CharSet.Unicode)] public static extern System.IntPtr SendMessageTimeout(System.IntPtr hWnd, uint Msg, System.UIntPtr wParam, string lParam, uint fuFlags, uint uTimeout, out System.UIntPtr lpdwResult);'
  }
  $r = [UIntPtr]::Zero
  [void][AgenvEnv]::SendMessageTimeout([IntPtr]0xffff, 0x1A, [UIntPtr]::Zero, 'Environment', 2, 5000, [ref]$r)
}

function Invoke-Launch([string]$name) {
  $profile = [Environment]::GetFolderPath('UserProfile')
  if (-not $profile -or -not $env:USERPROFILE -or [IO.Path]::GetFullPath($env:USERPROFILE).TrimEnd('\', '/') -ine [IO.Path]::GetFullPath($profile).TrimEnd('\', '/')) { throw 'refusing to register a user task for another home' }
  if ($name -notmatch '^[A-Za-z0-9._-]+$') { throw "command name '$name' is not a plain file name" }
  $id = [guid]::NewGuid().ToString('N').Substring(0, 12)
  $task = "agenv-launch-probe-$id"
  $dir = Join-Path $env:TEMP $task
  New-Item -ItemType Directory -Force -Path $dir | Out-Null
  # An elevated caller's new directory is owned by Administrators, which the task's limited token
  # holds only as deny-only, so the launching user is granted write access explicitly.
  $user = [Security.Principal.WindowsIdentity]::GetCurrent().Name
  & "$env:windir\System32\icacls.exe" $dir /grant ($user + ':(OI)(CI)M') /Q | Out-Null
  if ($LASTEXITCODE) { throw "icacls exited $LASTEXITCODE granting $user on $dir" }
  $whereOut = Join-Path $dir 'where.txt'
  $versionOut = Join-Path $dir 'version.txt'
  $done = Join-Path $dir 'done.txt'
  $line = 'where.exe ' + $name + ' 1>"' + $whereOut + '" 2>&1 & ' + $name + ' --version 1>"' + $versionOut + '" 2>&1 & echo done>"' + $done + '"'
  $settings = New-ScheduledTaskSettingsSet -Hidden -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -ExecutionTimeLimit (New-TimeSpan -Minutes 2)
  # The launch runs in the user's signed-in desktop session, where a terminal or shortcut would
  # start, through a headless console host so no window appears. Measured 2026-11-03 on a 26300
  # guest: an S4U task never left Queued, so a user with no desktop session is reported, not faked.
  $me = $user.Split('\')[-1]
  $desktop = @(Get-CimInstance Win32_Process -Filter "Name='explorer.exe'" | Where-Object { (Invoke-CimMethod -InputObject $_ -MethodName GetOwner).User -eq $me })
  if (-not $desktop.Count) { return @{ task = $null; logonType = 'none'; finished = $false; reason = "$user has no signed-in desktop session"; matches = @(); version = $null } }
  $logon = 'Interactive'
  $action = New-ScheduledTaskAction -Execute "$env:windir\System32\conhost.exe" -Argument ('--headless "' + $env:windir + '\System32\cmd.exe" /d /s /c "' + $line + '"') -WorkingDirectory $env:SystemDrive\
  Register-ScheduledTask -TaskName $task -Action $action -Principal (New-ScheduledTaskPrincipal -UserId $user -LogonType Interactive -RunLevel Limited) -Settings $settings | Out-Null
  $started = Get-Date
  try {
    Start-ScheduledTask -TaskName $task
    $deadline = $started.AddSeconds($TimeoutSeconds)
    while (-not (Test-Path -LiteralPath $done) -and (Get-Date) -lt $deadline) { Start-Sleep -Milliseconds 300 }
    $finished = Test-Path -LiteralPath $done
    $info = Get-ScheduledTaskInfo -TaskName $task -ErrorAction SilentlyContinue
    $found = @()
    if (Test-Path -LiteralPath $whereOut) { $found = @(Get-Content -LiteralPath $whereOut | Where-Object { $_ -like '?:\*' } | ForEach-Object { [string]$_ }) }
    $version = $null
    if (Test-Path -LiteralPath $versionOut) { $version = ((Get-Content -LiteralPath $versionOut) -join [Environment]::NewLine).Trim() }
    @{ task = $task; logonType = $logon; finished = $finished; lastTaskResult = $info.LastTaskResult; lastRunTime = "$($info.LastRunTime)"; matches = $found; version = $version; startedAt = $started.ToUniversalTime().ToString('o'); endedAt = (Get-Date).ToUniversalTime().ToString('o') }
  } finally {
    Unregister-ScheduledTask -TaskName $task -Confirm:$false -ErrorAction SilentlyContinue
    Remove-Item -LiteralPath $dir -Recurse -Force -ErrorAction SilentlyContinue
  }
}

$result = switch ($Mode) {
  'read' { @{ user = (Read-Scope 'User'); machine = (Read-Scope 'Machine') } }
  'write' {
    # The value keeps its stored kind; a Path that did not exist is created expandable.
    $kind = [Microsoft.Win32.RegistryValueKind]::ExpandString
    $was = Read-Scope $Scope
    if ($was.kind -eq 'String') { $kind = [Microsoft.Win32.RegistryValueKind]::String }
    $k = Open-EnvKey $Scope $true
    try { $k.SetValue('Path', $Value, $kind) } finally { $k.Dispose() }
    Send-SettingChange
    @{ scope = $Scope; written = (Read-Scope $Scope) }
  }
  'launch' { Invoke-Launch $Command }
}
$result | ConvertTo-Json -Depth 5 -Compress
