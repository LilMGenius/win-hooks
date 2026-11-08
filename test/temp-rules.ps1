param([Parameter(Mandatory)][string]$ShortTarget)
$ErrorActionPreference = 'Stop'
. (Join-Path $PSScriptRoot '../scripts/common.ps1')
$profileDir = [Environment]::GetFolderPath('UserProfile')
$key = [Microsoft.Win32.Registry]::CurrentUser.OpenSubKey('Environment')
try {
    $install = [IO.File]::ReadAllText((Join-Path $PSScriptRoot '../packaging/install.ps1'))
    $line = @($install -split "`n" | Where-Object { $_.StartsWith('$temps = ') })
    if ($line.Count -ne 1) { throw 'installer temp roots declaration not found exactly once' }
    . ([scriptblock]::Create($line[0]))
    $installRoots = @($temps | ForEach-Object { [IO.Path]::GetFullPath([Environment]::ExpandEnvironmentVariables($_)).TrimEnd('\', '/') + '\' })
    $envKey = $key
    $raw = { param($n) [string]$envKey.GetValue($n, '', [Microsoft.Win32.RegistryValueOptions]::DoNotExpandEnvironmentNames) -ireplace '%USERPROFILE%', $profileDir }
    $verify = [IO.File]::ReadAllText((Join-Path $PSScriptRoot '../scripts/verify.ps1'))
    $match = [regex]::Match($verify, '(?ms)^\s*\$tempRoots = .*?(?=^\s*\$tempEntries = )')
    if (-not $match.Success) { throw 'verify temp roots declaration not found' }
    . ([scriptblock]::Create($match.Value))
    $verifyRoots = @($tempRoots)
} finally { $key.Close() }
Add-Type -Namespace AgenvTempTest -Name Native -MemberDefinition '[DllImport("kernel32.dll", CharSet = CharSet.Unicode)] public static extern uint GetShortPathName(string path, System.Text.StringBuilder output, uint length);'
$profileTemp = Join-Path $profileDir 'AppData\Local\Temp'
$short = [System.Text.StringBuilder]::new(1024)
if (-not [AgenvTempTest.Native]::GetShortPathName($ShortTarget, $short, $short.Capacity) -or $short.ToString() -notmatch '~[0-9]') { throw 'cannot obtain an 8.3 short temp path' }
$paths = @((Join-Path ([Environment]::GetFolderPath('Windows')) 'Temp\agenv-rule'), (Join-Path $profileTemp 'agenv-rule'), $short.ToString(), (Join-Path $profileDir 'agenv-normal'))
$results = foreach ($path in $paths) {
    $entry = [IO.Path]::GetFullPath($path).TrimEnd('\', '/') + '\'
    $installer = @($installRoots | Where-Object { $entry.StartsWith($_, [StringComparison]::OrdinalIgnoreCase) }).Count -gt 0
    $verifyResult = @($verifyRoots | Where-Object { $entry.StartsWith($_, [StringComparison]::OrdinalIgnoreCase) }).Count -gt 0
    $common = -not (Test-UserEnvWrite -Path $path 6>$null)
    [pscustomobject]@{ path = $path; installer = $installer; verify = $verifyResult; common = $common }
}
$results | ConvertTo-Json -Compress
