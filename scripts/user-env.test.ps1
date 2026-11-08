param([string]$Common = (Join-Path $PSScriptRoot 'common.ps1'))
$ErrorActionPreference = 'Stop'
if (-not $IsWindows) { exit 0 }
$source = [IO.File]::ReadAllText($Common)
$source = $source.Replace('Split-Path -Parent $PSScriptRoot', "'test-root'")
# Rewrite the old implementation's static calls too, so the regression is safe while red.
$source = $source.Replace("[Environment]::GetEnvironmentVariable('Path', 'User')", "(Get-UserEnvironmentValue 'Path')")
$source = $source.Replace("[Environment]::SetEnvironmentVariable('Path', ((`$add + `$current) -join ';'), 'User')", "Set-UserEnvironmentValue 'Path' ((`$add + `$current) -join ';')")
$source = $source.Replace("[Environment]::GetEnvironmentVariable(`$Name, 'User')", '(Get-UserEnvironmentValue $Name)')
$source = $source.Replace("[Environment]::SetEnvironmentVariable(`$Name, `$Value, 'User')", 'Set-UserEnvironmentValue $Name $Value')
if ($source -match "SetEnvironmentVariable\([^\r\n]*'User'") { throw 'unintercepted user environment writer' }
. ([scriptblock]::Create($source))
$proxy = Join-Path ([Environment]::GetFolderPath('UserProfile')) 'CLIProxyAPI_1.0_windows_amd64'
$script:values = @{ Path = $proxy; CLI_PROXY_API_HOME = $proxy }
$script:writes = @()
function Get-UserEnvironmentValue([string]$Name) { return $script:values[$Name] }
function Set-UserEnvironmentValue([string]$Name, [string]$Value) { $script:writes += $Name; $script:values[$Name] = $Value }
function Get-UserTempRoots { return @( ((Join-Path ([Environment]::GetFolderPath('Windows')) 'Temp') + '\'); [IO.Path]::GetTempPath() ) }
$realProfile = $env:USERPROFILE
$oldTemp = $env:TEMP
try {
    $env:USERPROFILE = Join-Path ([IO.Path]::GetTempPath()) 'agenv-fake-profile'
    $env:TEMP = $env:USERPROFILE
    $manifest = [pscustomobject]@{ pathEntries = @('{HOME}/bin'); env = [pscustomobject]@{ CLI_PROXY_API_HOME = '{HOME}/proxy' } }
    Add-PathEntries $manifest | Out-Null
    Set-UserEnv -Name 'AGENV_GUARD_TEST' -Value 'planted'
    if ($script:writes.Count) { throw ('sandbox wrote user environment: ' + ($script:writes -join ',')) }
    Write-Output 'PASS: fake profile refuses PATH and environment writes'
    $env:USERPROFILE = $realProfile
    $env:TEMP = $oldTemp
    $manifest.pathEntries = @((Join-Path ([Environment]::GetFolderPath('Windows')) 'Temp\agenv-test'))
    Add-PathEntries $manifest | Out-Null
    if ($script:writes.Count) { throw ('temp entry wrote user environment: ' + ($script:writes -join ',')) }
    Write-Output 'PASS: Windows temp entry refuses all PATH writes'
    $manifest.pathEntries = @((Join-Path $realProfile 'agenv-test-bin'))
    Add-PathEntries $manifest | Out-Null
    if ($script:values.Path -notlike '*CLIProxyAPI_1.0_windows_amd64*') { throw 'a different manifest proxy home retired the stored proxy entry' }
    Write-Output 'PASS: a different proxy home preserves the stored proxy entry'
} finally {
    $env:USERPROFILE = $realProfile
    $env:TEMP = $oldTemp
}
