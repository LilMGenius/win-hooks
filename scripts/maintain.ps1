#!/usr/bin/env pwsh
[CmdletBinding()]
param(
    [ValidateSet('Audit', 'Apply')][string]$Mode = 'Audit',
    [ValidateSet('All', 'Npm', 'CliProxyApi', 'OmoShims')][string]$Scope = 'All',
    [string]$DataRoot
)

$ErrorActionPreference = 'Stop'
. (Join-Path $PSScriptRoot 'common.ps1')
if ($DataRoot) { Set-DataRoot $DataRoot }
# Shim repair reads no profile; npm and cli-proxy-api reconcile the profile's pins.
if ($Scope -ne 'OmoShims') {
    $manifest = Get-ProfileManifest
    $manifestPath = Join-Path (Get-DataRoot) 'manifest.json'
}
function Save-Manifest {
    # In-place write preserves installed file hardlinks; the caller reviews this diff.
    $text = [IO.File]::ReadAllText($manifestPath)
    $previous = $text | ConvertFrom-Json
    $pairs = @()
    for ($i = 0; $i -lt $previous.npmGlobals.Count; $i++) { $pairs += ,@($previous.npmGlobals[$i], $manifest.npmGlobals[$i]) }
    $pairs += ,@($previous.cliProxyApi.release, $manifest.cliProxyApi.release)
    foreach ($key in @('CLI_PROXY_API_HOME', 'CLI_PROXY_API_HOME_POSIX')) { $pairs += ,@($previous.env.$key, $manifest.env.$key) }
    foreach ($pair in $pairs) {
        if ($pair[0] -eq $pair[1]) { continue }
        $before = ConvertTo-Json -InputObject $pair[0] -Compress
        $after = ConvertTo-Json -InputObject $pair[1] -Compress
        if ([regex]::Matches($text, [regex]::Escape($before)).Count -ne 1) { throw 'Manifest value is not unique; review before updating' }
        $text = $text.Replace($before, $after)
    }
    if ($text -ne [IO.File]::ReadAllText($manifestPath)) { [IO.File]::WriteAllText($manifestPath, $text) }
}

if ($Scope -in 'All', 'Npm') {
    # npm owns discovery and installation: https://docs.npmjs.com/cli/commands/npm-view
    $installedJson = & npm ls -g --depth=0 --json 2>$null | Out-String
    if ($LASTEXITCODE -ne 0) { throw 'npm inventory failed' }
    $installed = ($installedJson | ConvertFrom-Json).dependencies
    foreach ($spec in @($manifest.npmGlobals)) {
        $name = $spec.Substring(0, $spec.LastIndexOf('@'))
        $entry = $installed.PSObject.Properties[$name]
        if (-not $entry) { Write-Output "$name missing; use bootstrap to install"; continue }
        $dependency = $entry.Value
        $latest = (& npm view $name dist-tags.latest --json --fetch-retries=0 --fetch-timeout=15000 | ConvertFrom-Json)
        if ($LASTEXITCODE -ne 0 -or $latest -notmatch '^\d+\.\d+\.\d+([+-].+)?$') { throw "Cannot resolve publisher version: $name" }
        $linked = $dependency.PSObject.Properties['resolved'] -and $dependency.resolved -like 'file:*'
        Write-Output "$name installed=$($dependency.version) latest=$latest sourceLinked=$([bool]$linked)"
        if ($Mode -eq 'Apply' -and $linked -and $dependency.version -eq $latest) {
            $manifest.npmGlobals = @($manifest.npmGlobals | ForEach-Object { if ($_ -eq $spec) { "$name@$latest" } else { $_ } })
            Save-Manifest
        }
        if ($Mode -eq 'Apply' -and -not $linked) {
            if ($dependency.version -ne $latest) {
                & npm install -g "$name@$latest" --fetch-retries=0 --fetch-timeout=30000
                if ($LASTEXITCODE -ne 0) { throw "npm update failed: $name" }
                $actual = (& npm ls -g $name --depth=0 --json | ConvertFrom-Json).dependencies.$name.version
                if ($LASTEXITCODE -ne 0 -or $actual -ne $latest) { throw "Installed version mismatch: $name" }
            }
            $manifest.npmGlobals = @($manifest.npmGlobals | ForEach-Object { if ($_ -eq $spec) { "$name@$latest" } else { $_ } })
            Save-Manifest
        }
    }
}

if ($Scope -in 'All', 'OmoShims') {
    . (Join-Path $PSScriptRoot 'omo-shims.ps1')
    Repair-OmoShims -Mode $Mode
}

if ($Scope -in 'All', 'CliProxyApi') {
    # GitHub Releases API owns platform assets and SHA256 digest; never accept a missing digest.
    # https://docs.github.com/rest/releases/assets
    $repo = ([uri]$manifest.cliProxyApi.repo).AbsolutePath.Trim('/')
    $release = Invoke-RestMethod -Uri "https://api.github.com/repos/$repo/releases/latest" -TimeoutSec 20
    $version = $release.tag_name -replace '^v', ''
    if ($version -notmatch '^\d+\.\d+\.\d+$') { throw 'Unexpected stable release tag' }
    $os = if ($IsWindows) { 'windows' } elseif ($IsMacOS) { 'darwin' } else { 'linux' }
    $arch = switch ([Runtime.InteropServices.RuntimeInformation]::OSArchitecture) { 'X64' { 'amd64' } 'Arm64' { 'aarch64' } default { throw 'Unsupported architecture' } }
    $extension = if ($IsWindows) { 'zip' } else { 'tar.gz' }
    $name = "CLIProxyAPI_${version}_${os}_${arch}.$extension"
    $asset = @($release.assets | Where-Object name -eq $name)
    if ($asset.Count -ne 1 -or $asset[0].digest -notmatch '^sha256:[a-fA-F0-9]{64}$') { throw 'Require one platform asset with publisher SHA256 digest' }
    $activeHome = if ($IsWindows) { [Environment]::GetEnvironmentVariable('CLI_PROXY_API_HOME', 'User') } else { $env:CLI_PROXY_API_HOME }
    $binaryName = if ($IsWindows) { 'cli-proxy-api.exe' } else { 'cli-proxy-api' }
    Write-Output "cli-proxy-api latest=$version activeHome=$activeHome manifest=$($manifest.cliProxyApi.release)"
    if ($Mode -eq 'Audit') {
        $service = (Get-ProductManifest).tasks.cliProxyApi
        if ($IsWindows) { Get-ScheduledTask -TaskName $service.taskName -TaskPath $service.taskPath | ForEach-Object { $_.Actions | Select-Object Execute, Arguments } }
        return
    }
    $destination = Join-Path (Get-LocalHome) "CLIProxyAPI_${version}_${os}_${arch}"
    $binary = Join-Path $destination $binaryName
    & {
        $stage = Join-Path ([IO.Path]::GetTempPath()) ('agenv-' + [guid]::NewGuid())
        New-Item -ItemType Directory -Path $stage | Out-Null
        $archive = Join-Path $stage $name
        Invoke-WebRequest -Uri $asset[0].browser_download_url -OutFile $archive -TimeoutSec 60
        if ((Get-FileHash -LiteralPath $archive -Algorithm SHA256).Hash -ine $asset[0].digest.Substring(7)) { throw 'Release SHA256 mismatch' }
        $unpacked = Join-Path $stage 'unpacked'
        New-Item -ItemType Directory -Path $unpacked | Out-Null
        if ($IsWindows) { Expand-Archive -LiteralPath $archive -DestinationPath $unpacked }
        else { & tar -xzf $archive -C $unpacked; if ($LASTEXITCODE -ne 0) { throw 'Archive extraction failed' } }
        $publishedBinary = Join-Path $unpacked $binaryName
        if (Test-Path -LiteralPath $binary) {
            if ((Get-FileHash -LiteralPath $binary).Hash -ne (Get-FileHash -LiteralPath $publishedBinary).Hash) { throw 'Existing executable differs from verified publisher archive' }
        } else {
            New-Item -ItemType Directory -Path $destination -Force | Out-Null
            Copy-Item -LiteralPath $publishedBinary -Destination $binary
            if (-not $IsWindows) { & chmod +x $binary; if ($LASTEXITCODE -ne 0) { throw 'Executable permission failed' } }
        }
        Write-Output 'PASS: archive publisher SHA256 and installed executable bytes'
    }
    $banner = (& $binary -h 2>&1 | Out-String)
    if ($banner -notmatch ('Version:\s*' + [regex]::Escape($version) + '\b')) { throw 'Executable version differs from release' }
    $config = Join-Path $destination 'config.yaml'
    if (-not (Test-Path -LiteralPath $config)) {
        if (-not $activeHome -or -not (Test-Path -LiteralPath (Join-Path $activeHome 'config.yaml'))) { throw 'Provide a live config before activation; credentials are never copied from a template automatically' }
        Copy-Item -LiteralPath (Join-Path $activeHome 'config.yaml') -Destination $config
    }
    # Keep the active process until the user can release requests; replacing a path is not a restart.
    $manifest.cliProxyApi.release = 'CLIProxyAPI_' + $version
    if ($IsWindows) { $manifest.env.CLI_PROXY_API_HOME = '{HOME}/' + (Split-Path -Leaf $destination) }
    else {
        $manifest.env.CLI_PROXY_API_HOME_POSIX = '{HOME}/' + (Split-Path -Leaf $destination)
        $manifest.env.CLI_PROXY_API_HOME = $manifest.env.CLI_PROXY_API_HOME -replace 'CLIProxyAPI_[0-9.]+_', ('CLIProxyAPI_' + $version + '_')
    }
    Save-Manifest
    if ($IsWindows) { & (Join-Path $PSScriptRoot 'repair-service.ps1') }
    else {
        $env:CLI_PROXY_API_HOME = $destination
        Write-Output "Activation pending: persist CLI_PROXY_API_HOME=$destination in the login environment and reconcile the platform service manager before restarting."
    }
    Write-Output 'Installation reconciled. Existing processes retain their binary until a controlled restart; old releases are retained for rollback.'
}
