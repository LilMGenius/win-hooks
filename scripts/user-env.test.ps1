$ErrorActionPreference = 'Stop'
. (Join-Path $PSScriptRoot 'common.ps1')
if (-not $IsWindows) { exit 0 }
$beforePath = [Environment]::GetEnvironmentVariable('Path', 'User')
$name = 'AGENV_GUARD_TEST_' + [guid]::NewGuid().ToString('N')
$fakeHome = Join-Path ([IO.Path]::GetTempPath()) ('agenv-guard-' + [guid]::NewGuid().ToString('N'))
$oldProfile = $env:USERPROFILE
$oldTemp = $env:TEMP
try {
    $env:USERPROFILE = $fakeHome
    $env:TEMP = $fakeHome
    $manifest = [pscustomobject]@{ pathEntries = @('{HOME}/bin'); env = [pscustomobject]@{ CLI_PROXY_API_HOME = '{HOME}/proxy' } }
    Add-PathEntries $manifest | Out-Null
    Set-UserEnv -Name $name -Value 'planted'
    $pathUnchanged = [Environment]::GetEnvironmentVariable('Path', 'User') -ceq $beforePath
    $envUnchanged = $null -eq [Environment]::GetEnvironmentVariable($name, 'User')
} finally {
    $env:USERPROFILE = $oldProfile
    $env:TEMP = $oldTemp
    $afterPath = [Environment]::GetEnvironmentVariable('Path', 'User')
    $planted = Join-Path $fakeHome 'bin'
    if ($afterPath -cne $beforePath) {
        $expected = (@($beforePath -split ';' | Where-Object { $_ }) -join ';')
        $remaining = @(($afterPath -split ';') | Where-Object { $_ -cne $planted }) -join ';'
        if ($remaining -ceq $expected) { [Environment]::SetEnvironmentVariable('Path', $beforePath, 'User') }
        else { throw 'PATH changed concurrently; the planted entry needs manual removal' }
    }
    if ([Environment]::GetEnvironmentVariable($name, 'User') -ceq 'planted') { [Environment]::SetEnvironmentVariable($name, $null, 'User') }
}
if (-not $pathUnchanged -or -not $envUnchanged) { throw "sandbox wrote user environment: PATH unchanged=$pathUnchanged; variable unchanged=$envUnchanged" }
Write-Output 'PASS: sandbox leaves user PATH and user environment unchanged'
$beforePath = [Environment]::GetEnvironmentVariable('Path', 'User')
$tempManifest = [pscustomobject]@{ pathEntries = @((Join-Path ([IO.Path]::GetTempPath()) ('agenv-path-' + [guid]::NewGuid().ToString('N')))); env = [pscustomobject]@{ CLI_PROXY_API_HOME = '{HOME}/proxy' } }
try {
    Add-PathEntries $tempManifest | Out-Null
    $tempUnchanged = [Environment]::GetEnvironmentVariable('Path', 'User') -ceq $beforePath
} finally {
    $afterPath = [Environment]::GetEnvironmentVariable('Path', 'User')
    if ($afterPath -cne $beforePath) {
        $remaining = @(($afterPath -split ';') | Where-Object { $_ -cne $tempManifest.pathEntries[0] }) -join ';'
        if ($remaining -ceq (@($beforePath -split ';' | Where-Object { $_ }) -join ';')) { [Environment]::SetEnvironmentVariable('Path', $beforePath, 'User') }
        else { throw 'PATH changed concurrently; the planted entry needs manual removal' }
    }
}
if (-not $tempUnchanged) { throw 'temp entry changed user PATH' }
Write-Output 'PASS: temp entry leaves user PATH unchanged for the real profile'
