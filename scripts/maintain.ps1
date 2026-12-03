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
# Shim repair reads no profile. npm and cli-proxy-api read the profile's holds and settings, and
# never write it: this script installs, and agenv save records the versions that now run.
if ($Scope -ne 'OmoShims') { $manifest = Get-ProfileManifest }

if ($Scope -in 'All', 'Npm') {
    # npm owns discovery and installation: https://docs.npmjs.com/cli/commands/npm-view
    $installedJson = & npm ls -g --depth=0 --json 2>$null | Out-String
    if ($LASTEXITCODE -ne 0) { throw 'npm inventory failed' }
    $installed = ($installedJson | ConvertFrom-Json).dependencies
    $modules = Join-Path (& npm prefix -g) 'node_modules'
    # npm 12 blocks dependency install scripts outside an allowScripts policy, and a global install has no
    # package.json to hold one (npm docs, npm-install-scripts), so every update here runs them.
    $allowScripts = '--dangerously-allow-all-scripts'
    # Windows cannot replace an executable a process holds: one held binary failed a whole `npm update -g`
    # with EBUSY (2026-11-22, a language server's daemon). Holders are stopped, except a CLI hosting live
    # agent sessions, whose update waits for the person to close them.
    $sessionHosts = @('@openai/codex', 'opencode-ai')
    $processes = if ($IsWindows) { @(Get-CimInstance Win32_Process | Where-Object ExecutablePath) } else { @() }
    function Get-Holders([string]$Dir) { @($processes | Where-Object { $_.ExecutablePath.StartsWith("$Dir\", 'OrdinalIgnoreCase') }) }
    # When the desktop app owns the OpenCodex runtime, its npm copy follows the desktop version, not npm latest;
    # an `ocx update` on a desktop install only prints advice, so the copy drifted (2.100.6 against 2.100.8).
    $desktopVersion = $null
    $desktopOcx = if ($IsWindows) { Join-Path $env:ProgramFiles 'OpenCodex\ocx.exe' }
    if ($manifest.opencodex.desktopOwnsRuntime -and $desktopOcx -and (Test-Path -LiteralPath $desktopOcx)) {
        $desktopVersion = (& $desktopOcx update --desktop --check --json | ConvertFrom-Json).installedVersion
    }
    # Every global install is kept current; only the manifest's own entries are pinned.
    $listed = @($manifest.npmGlobals | ForEach-Object { $_.Substring(0, $_.LastIndexOf('@')) })
    $names = @($listed) + @($installed.PSObject.Properties.Name | Where-Object { $listed -notcontains $_ -and $_ -ne 'npm' })
    $failed = @()
    foreach ($name in $names) {
        $spec = $manifest.npmGlobals | Where-Object { $_.StartsWith("$name@") -and $_.LastIndexOf('@') -eq $name.Length } | Select-Object -First 1
        $entry = $installed.PSObject.Properties[$name]
        if (-not $entry) { Write-Output "$name missing; use bootstrap to install"; continue }
        $dependency = $entry.Value
        $latest = (& npm view $name dist-tags.latest --json --fetch-retries=0 --fetch-timeout=15000 | ConvertFrom-Json)
        if ($LASTEXITCODE -ne 0 -or $latest -notmatch '^\d+\.\d+\.\d+([+-].+)?$') { throw "Cannot resolve publisher version: $name" }
        # A profile can hold a package on one major when a consumer needs it there; the hold names its reason.
        $hold = if ($manifest.PSObject.Properties['npmHolds']) { $manifest.npmHolds.PSObject.Properties[$name] } else { $null }
        $target = if ($name -eq $manifest.opencodex.package -and $desktopVersion) { $desktopVersion }
            elseif ($hold) { @(& npm view "$name@$($hold.Value.major)" version --json --fetch-retries=0 --fetch-timeout=15000 | ConvertFrom-Json)[-1] }
            else { $latest }
        $linked = $dependency.PSObject.Properties['resolved'] -and $dependency.resolved -like 'file:*'
        Write-Output "$name installed=$($dependency.version) latest=$latest target=$target sourceLinked=$([bool]$linked) listed=$([bool]$spec)"
        if ($Mode -eq 'Apply' -and -not $linked) {
            if ($dependency.version -ne $target) {
                $holders = @(Get-Holders (Join-Path $modules $name))
                if ($holders.Count -and $sessionHosts -contains $name) { Write-Output "$name held by session PID $($holders.ProcessId -join ', '); close them and rerun"; $failed += $name; continue }
                $holders | ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }
                & npm install -g "$name@$target" $allowScripts --fetch-retries=0 --fetch-timeout=30000
                if ($LASTEXITCODE -ne 0) { $failed += $name; continue }
                $actual = (& npm ls -g $name --depth=0 --json | ConvertFrom-Json).dependencies.$name.version
                if ($LASTEXITCODE -ne 0 -or $actual -ne $target) { Write-Output "Installed version mismatch: $name"; $failed += $name; continue }
            }
        }
    }
    # npm moves a package folder it cannot delete to .<name>-<random> and leaves it, with the held binary inside.
    # Windows keeps reporting a moved executable under the path it started from, so the holders are found
    # by the package folder the retired one came from.
    $retired = @(Get-ChildItem -LiteralPath $modules -Directory -Force -Filter '.*-*') + @(Get-ChildItem -LiteralPath $modules -Directory -Filter '@*' | ForEach-Object { Get-ChildItem -LiteralPath $_.FullName -Directory -Force -Filter '.*-*' })
    if ($Mode -eq 'Apply' -and $IsWindows) { $processes = @(Get-CimInstance Win32_Process | Where-Object ExecutablePath) }
    foreach ($folder in $retired) {
        Write-Output "retired npm folder: $($folder.FullName)"
        if ($Mode -ne 'Apply') { continue }
        $origin = Join-Path $folder.Parent.FullName ($folder.Name -replace '^\.(.+)-[^-]+$', '$1')
        $holders = @(Get-Holders $origin) + @(Get-Holders $folder.FullName)
        if ($holders | Where-Object { $_.Name -match '^(codex|opencode)' }) { Write-Output "  kept: held by session PID $($holders.ProcessId -join ', ')"; continue }
        $holders | ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }
        Remove-Item -LiteralPath $folder.FullName -Recurse -Force -ErrorAction SilentlyContinue
        if (Test-Path -LiteralPath $folder.FullName) { $failed += $folder.Name }
    }
    # bun keeps its own global tree and blocks a dependency's lifecycle script until the package is in that
    # tree's trustedDependencies (https://bun.com/docs/cli/pm, `bun pm trust`). Approving scripts only on the
    # npm side left `bun update -g` reporting "Blocked 1 postinstall" (2026-11-25, protobufjs under omo-ai),
    # so every bun update here trusts what it installed, and a blocked script left afterwards fails the run.
    # `bun pm trust --all` exits 1 when nothing is left to trust ("0 scripts ran", bun 1.4.5), so it runs only
    # while `bun pm -g untrusted` lists a blocked script.
    if (Get-Command bun -CommandType Application -ErrorAction SilentlyContinue) {
        function Get-BunUntrusted { & bun pm -g untrusted 2>&1 | Where-Object { "$_" -match '\[(preinstall|install|postinstall|prepare)\]' } }
        if ($Mode -eq 'Apply') {
            & bun update -g
            if ($LASTEXITCODE -ne 0) { $failed += 'bun update -g' }
        }
        $untrusted = @(Get-BunUntrusted)
        if ($untrusted.Count -and $Mode -eq 'Apply') {
            & bun pm -g trust --all
            if ($LASTEXITCODE -ne 0) { $failed += 'bun pm -g trust --all' }
            $untrusted = @(Get-BunUntrusted)
        }
        Write-Output "bun $(& bun --version) blockedScripts=$($untrusted.Count)"
        if ($untrusted.Count -and $Mode -eq 'Apply') { $failed += 'bun blocked lifecycle scripts' }
    }
    if ($failed) { throw "npm update failed: $($failed -join ', ')" }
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
    Write-Output "cli-proxy-api latest=$version activeHome=$activeHome pin=$(@($manifest.tools | Where-Object id -eq 'cli-proxy-api')[0].version)"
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
    # repair-service.ps1 starts the task from the profile's CLI_PROXY_API_HOME, which names the release
    # folder, so this scope still moves that home and the pin together; both writes leave once the
    # release folder gives way to the adapter's version pointer.
    $manifestPath = Join-Path (Get-DataRoot) 'manifest.json'
    $text = [IO.File]::ReadAllText($manifestPath)
    $was = [regex]::Match($text, '("id":\s*"cli-proxy-api",\s*"version":\s*)"([^"]+)"')
    $homeKey = if ($IsWindows) { 'CLI_PROXY_API_HOME' } else { 'CLI_PROXY_API_HOME_POSIX' }
    $homeWas = [regex]::Match($text, '("' + $homeKey + '":\s*)"([^"]+)"')
    if (-not $was.Success -or -not $homeWas.Success) { throw 'The profile has no cli-proxy-api pin or home to move' }
    $text = $text.Remove($was.Index, $was.Length).Insert($was.Index, $was.Groups[1].Value + (ConvertTo-Json $version))
    $homeWas = [regex]::Match($text, '("' + $homeKey + '":\s*)"([^"]+)"')
    $text = $text.Remove($homeWas.Index, $homeWas.Length).Insert($homeWas.Index, $homeWas.Groups[1].Value + (ConvertTo-Json ('{HOME}/' + (Split-Path -Leaf $destination))))
    if (-not $IsWindows) { $text = [regex]::Replace($text, '("CLI_PROXY_API_HOME":\s*"[^"]*CLIProxyAPI_)[0-9.]+(_)', '${1}' + $version + '${2}') }
    # In-place write keeps a hardlinked manifest linked.
    if ($text -ne [IO.File]::ReadAllText($manifestPath)) { [IO.File]::WriteAllText($manifestPath, $text) }
    if ($IsWindows) { & (Join-Path $PSScriptRoot 'repair-service.ps1') }
    else {
        $env:CLI_PROXY_API_HOME = $destination
        Write-Output "Activation pending: persist CLI_PROXY_API_HOME=$destination in the login environment and reconcile the platform service manager before restarting."
    }
    Write-Output 'Installation reconciled. Existing processes retain their binary until a controlled restart; old releases are retained for rollback.'
}
