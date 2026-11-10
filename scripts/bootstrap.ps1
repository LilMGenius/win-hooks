#!/usr/bin/env pwsh
<#
.SYNOPSIS
  One-shot restore of the whole agentic coding environment on a fresh machine (pwsh 7).
.EXAMPLE
  pwsh -NoProfile -File .\scripts\bootstrap.ps1 -DryRun
  pwsh -NoProfile -File .\scripts\bootstrap.ps1
.PARAMETER DryRun
  Prints every action without touching the machine. Always exits 0 when the plan is complete.
.PARAMETER SkipInstall
  Only restores config files; does not install CLIs / plugins.
.PARAMETER SkipSecrets
  Do not restore secrets/ (cli-proxy-api auth tokens).
.PARAMETER DataRoot
  The checkout holding the profile to restore (its manifest.json, configs/ and secrets/).
  Defaults to the AGENV_DATA_ROOT environment variable; without either the run stops.
#>
[CmdletBinding()]
param(
    [switch]$DryRun,
    [switch]$SkipInstall,
    [switch]$SkipSecrets,
    [string]$DataRoot
)

. (Join-Path $PSScriptRoot 'common.ps1')
if ($DataRoot) { Set-DataRoot $DataRoot }

$product = Get-ProductManifest
$manifest = Get-ProfileManifest
$root = Get-DataRoot
$localHome = Get-LocalHome
$errors = @()

function Invoke-Step {
    param([string]$Label, [scriptblock]$Action)
    if ($DryRun) { Write-Info ('DRYRUN ' + $Label); return }
    try { & $Action; Write-Ok $Label }
    catch { Write-Fail ($Label + ' -> ' + $_.Exception.Message); $script:errors += $Label }
}

function Invoke-Tool {
    param([string]$Exe, [string[]]$ToolArgs, [string]$Label)
    if ($DryRun) { Write-Info ('DRYRUN ' + $Exe + ' ' + ($ToolArgs -join ' ')); return }
    if (-not (Get-Command $Exe -ErrorAction SilentlyContinue)) { Write-Skip ($Label + ' (' + $Exe + ' not on PATH)'); return }
    & $Exe @ToolArgs 2>&1 | Out-Null
    if ($LASTEXITCODE -eq 0) { Write-Ok $Label } else { Write-Skip ($Label + ' (exit ' + $LASTEXITCODE + ')') }
}

# Mirror of snapshot.ps1's Save-Tree: de-tokenize text files back to this
# machine's home on the way out, byte-copy everything else.
function Restore-Tree {
    param([string]$SrcRoot, [string]$DestRoot)
    Get-ChildItem -LiteralPath $SrcRoot -Force | ForEach-Object {
        $target = Join-Path $DestRoot $_.Name
        if ($_.PSIsContainer) {
            New-Item -ItemType Directory -Force -Path $target | Out-Null
            Restore-Tree -SrcRoot $_.FullName -DestRoot $target
        } elseif (Test-TextFile $_.FullName) {
            $f = Read-TextFile $_.FullName
            Write-TextFile -Path $target -Text (ConvertFrom-Portable $f.Text) -Encoding $f.Encoding
        } else {
            $null = Copy-FileIfChanged -Source $_.FullName -Destination $target
        }
    }
}

Write-Step ($product.name + ' bootstrap  home=' + $localHome + '  data=' + $root + '  dryRun=' + [bool]$DryRun)

# ---------------------------------------------------------------- 1. prerequisites
Write-Step '1/9 Prerequisites'
foreach ($t in @('node', 'npm', 'git')) {
    if (Get-Command $t -ErrorAction SilentlyContinue) { Write-Ok ('found ' + $t) }
    else { Write-Fail ('MISSING ' + $t + ' - install it first (node >= 20, git)'); $errors += ('missing ' + $t) }
}
if ($PSVersionTable.PSVersion.Major -ge 7) { Write-Ok ('pwsh ' + $PSVersionTable.PSVersion) }
else { Write-Fail 'pwsh 7+ required (winget install Microsoft.PowerShell)'; $errors += 'pwsh7' }

# ---------------------------------------------------------------- 2. npm globals
Write-Step '2/9 Global CLIs'
if ($SkipInstall) { Write-Skip 'npm globals (-SkipInstall)' }
else {
    # One inventory up front, so a package already at its pinned version is not reinstalled.
    $present = $null
    if (-not $DryRun -and (Get-Command 'npm' -ErrorAction SilentlyContinue)) {
        try { $present = (& npm ls -g --depth=0 --json 2>$null | Out-String | ConvertFrom-Json).dependencies } catch { }
    }
    foreach ($pkg in $manifest.npmGlobals) {
        $name = $pkg.Substring(0, $pkg.LastIndexOf('@'))
        $want = $pkg.Substring($pkg.LastIndexOf('@') + 1)
        $have = if ($present -and $present.PSObject.Properties[$name]) { $present.PSObject.Properties[$name].Value.version }
        if ($have -eq $want) { Write-Ok ($pkg + ' (installed)'); continue }
        Invoke-Tool -Exe 'npm' -ToolArgs @('install', '-g', $pkg) -Label ('npm i -g ' + $pkg)
        if (-not $DryRun -and -not (Get-Command 'npm' -ErrorAction SilentlyContinue)) { break }
    }
}
Write-Info 'Claude Code CLI: install separately -> irm https://claude.ai/install.ps1 | iex   (macOS/Linux: curl -fsSL https://claude.ai/install.sh | bash)'
Write-Info 'Codex app (Windows): winget install OpenAI.Codex   /  macOS: brew install --cask codex'

# ---------------------------------------------------------------- 3. cli-proxy-api
Write-Step '3/9 cli-proxy-api'
$cpaHome = Get-CliProxyHome $manifest
Write-Info ('CLI_PROXY_API_HOME = ' + $cpaHome)
if (-not (Test-Path $cpaHome)) {
    Write-Info ('Download ' + $manifest.cliProxyApi.release + ' from ' + $manifest.cliProxyApi.repo + '/releases and extract to ' + $cpaHome)
}
Invoke-Step ('create ' + $cpaHome) { New-Item -ItemType Directory -Force -Path $cpaHome | Out-Null }
Invoke-Step 'set CLI_PROXY_API_HOME (user env)' {
    Set-UserEnv -Name 'CLI_PROXY_API_HOME' -Value $cpaHome
}
# CLI_PROXY_API_HOME is set above because PATH and the release directory hang off
# it. The rest of the manifest env block was declared and never restored, so a
# fresh machine came up missing every other variable the environment expects.
Invoke-Step 'set remaining manifest env vars' {
    foreach ($name in (Get-ManifestEnvNames $manifest | Where-Object { $_ -ne 'CLI_PROXY_API_HOME' })) {
        Set-UserEnv -Name $name -Value (Get-ManifestEnvValue $manifest $name)
    }
}
# The old step only touched PATH on Windows and only for CLI_PROXY_API_HOME, so
# three of the four declared entries were restored nowhere and POSIX got none.
Invoke-Step ('add pathEntries to PATH: ' + ($manifest.pathEntries -join ', ')) {
    Add-PathEntries $manifest | Out-Null
}
Write-Info ('run it with: ' + $(if ($IsWindows) { $manifest.cliProxyApi.run } else { $manifest.cliProxyApi.runPosix }))
Invoke-Step 'copy desktop launchers' {
    # The script throws on any failure, and it runs no native command on Windows,
    # so $LASTEXITCODE says nothing about it.
    & (Join-Path $PSScriptRoot 'copy-desktop-launchers.ps1')
}

# ------------------------------------------------------------------- 4. git/gpg
Write-Step '4/9 git identity + commit signing'
foreach ($kv in $manifest.git.config.PSObject.Properties) {
    if (-not $DryRun -and (& git config --global --get $kv.Name 2>$null) -eq $kv.Value) { Write-Ok ('git config ' + $kv.Name + ' (set)'); continue }
    Invoke-Tool -Exe 'git' -ToolArgs @('config', '--global', $kv.Name, $kv.Value) -Label ('git config ' + $kv.Name)
}
# commit.gpgsign is true, so gpg MUST be resolvable or every commit on this
# machine fails. Git for Windows ships gpg but leaves it off PATH.
$gpgProgram = if ($IsWindows) { $manifest.git.gpgProgram.windows } else { $manifest.git.gpgProgram.posix }
if ($IsWindows -and (Test-Path $gpgProgram)) {
    if (-not $DryRun -and (& git config --global --get gpg.program 2>$null) -eq $gpgProgram) { Write-Ok 'git config gpg.program (set)' }
    else { Invoke-Tool -Exe 'git' -ToolArgs @('config', '--global', 'gpg.program', $gpgProgram) -Label 'git config gpg.program' }
    $gitUsrBin = Split-Path -Parent $gpgProgram
    Invoke-Step 'add gpg dir to user PATH' {
        $userPath = [Environment]::GetEnvironmentVariable('Path', 'User')
        if ($userPath -notlike ('*' + $gitUsrBin + '*') -and (Test-UserEnvWrite -Path $gitUsrBin)) {
            [Environment]::SetEnvironmentVariable('Path', ($userPath + ';' + $gitUsrBin), 'User')
        }
        $env:Path = $env:Path + ';' + $gitUsrBin
    }
}
# The key itself is in the repo, so a fresh machine signs without a manual step.
# The public key is imported first: importing a secret key into an empty keyring
# fails with 'No public key' because gpg re-looks-up the public half.
$gpgExe = if ($IsWindows -and (Test-Path $gpgProgram)) { $gpgProgram } else { 'gpg' }
$keyDir = Join-Path $root $manifest.git.keyDir
# A profile that names signingKeys carries the secret key files themselves, which step 6 copies
# into the keyring; its public keys and owner trust are imported after that step.
$signingKeys = $manifest.PSObject.Properties['signingKeys'] ? $manifest.signingKeys : $null
if ($signingKeys) { Write-Info ('signing keys named by signingKeys are imported after step 6') }
elseif ($DryRun) { Write-Info ('DRYRUN import signing key from ' + $manifest.git.keyDir) }
elseif ($SkipSecrets) { Write-Skip 'signing key import (-SkipSecrets)' }
elseif (-not (Get-Command $gpgExe -ErrorAction SilentlyContinue)) {
    Write-Skip 'gpg not found - commits will fail until it is installed and the key imported'
}
else {
    & $gpgExe --list-secret-keys $manifest.git.config.'user.signingkey' 2>&1 | Out-Null
    if ($LASTEXITCODE -eq 0) { Write-Ok 'signing key already present' }
    elseif (-not (Test-Path $keyDir)) { Write-Skip ('signing key not in repo (' + $manifest.git.keyDir + ')') }
    else {
        Invoke-Step 'import gpg signing key' {
            & $gpgExe --batch --import (Join-Path $keyDir 'public-key.asc') 2>&1 | Out-Null
            & $gpgExe --batch --import (Join-Path $keyDir 'signing-key.asc') 2>&1 | Out-Null
            & $gpgExe --batch --import-ownertrust (Join-Path $keyDir 'ownertrust.txt') 2>&1 | Out-Null
            & $gpgExe --list-secret-keys $manifest.git.config.'user.signingkey' 2>&1 | Out-Null
            if ($LASTEXITCODE -ne 0) { throw 'key imported but gpg still cannot see it' }
        }
    }
}

# ---------------------------------------------------------------- 5. config files
Write-Step '5/9 Restore config files'
foreach ($f in $manifest.files) {
    $src = Join-Path $root $f.repo
    $dest = Expand-Token $f.live $manifest
    $optional = ($f.PSObject.Properties.Name -contains 'optional') -and $f.optional
    $winOnly = ($f.PSObject.Properties.Name -contains 'windowsOnly') -and $f.windowsOnly
    if ($winOnly -and -not $IsWindows) { Write-Skip ($f.repo + ' (windows only)'); continue }
    if ($f.repo -like 'secrets/*' -and $SkipSecrets) { Write-Skip ($f.repo + ' (-SkipSecrets)'); continue }
    if (-not (Test-Path $src)) {
        if ($optional) { Write-Skip ($f.repo + ' (not in repo)') } else { Write-Fail ('repo file missing: ' + $f.repo); $errors += $f.repo }
        continue
    }
    $rewrite = ($f.PSObject.Properties.Name -contains 'rewritePaths') -and $f.rewritePaths
    $bytes = if ($rewrite) { $f2 = Read-TextFile $src; Get-TextBytes -Text (ConvertFrom-Portable $f2.Text) -Encoding $f2.Encoding } else { [System.IO.File]::ReadAllBytes($src) }
    # A live file that already matches is left alone; one that differs is the
    # machine's own setting, so it is kept beside the restored file before the write.
    if ((Test-Path -LiteralPath $dest -PathType Leaf) -and [System.Linq.Enumerable]::SequenceEqual([byte[]][System.IO.File]::ReadAllBytes($dest), [byte[]]$bytes)) { Write-Ok ($f.repo + ' (unchanged)'); continue }
    Invoke-Step ($f.repo + ' -> ' + $dest) {
        New-Item -ItemType Directory -Force -Path (Split-Path -Parent $dest) | Out-Null
        if (Test-Path $dest) { Copy-Item -LiteralPath $dest -Destination ($dest + '.' + $product.name + '.bak') -Force }
        $null = Set-FileBytes -Path $dest -Bytes $bytes
    }
}

Write-Step '6/9 Restore config directories'
foreach ($d in $manifest.dirs) {
    $src = Join-Path $root $d.repo
    $dest = Expand-Token $d.live $manifest
    $isSecret = $d.repo -like 'secrets/*'
    if ($isSecret -and $SkipSecrets) { Write-Skip ($d.repo + ' (-SkipSecrets)'); continue }
    if (-not (Test-Path $src)) { Write-Skip ($d.repo + ' (not in repo)'); continue }
    Invoke-Step ($d.repo + ' -> ' + $dest) {
        New-Item -ItemType Directory -Force -Path $dest | Out-Null
        Restore-Tree -SrcRoot $src -DestRoot $dest
    }
}

if ($signingKeys -and -not $SkipSecrets) {
    $skDir = Join-Path $root $signingKeys.repo
    if ($DryRun) { Write-Info ('DRYRUN import public keys and owner trust from ' + $signingKeys.repo) }
    elseif (-not (Get-Command $gpgExe -ErrorAction SilentlyContinue)) { Write-Skip 'gpg not found - commits will fail until it is installed and the keys imported' }
    elseif (-not (Test-Path (Join-Path $skDir 'public-keys.asc'))) { Write-Skip ('signing keys not in repo (' + $signingKeys.repo + ')') }
    else {
        Invoke-Step 'import signing keys' {
            & $gpgExe --batch --import (Join-Path $skDir 'public-keys.asc') 2>&1 | Out-Null
            & $gpgExe --batch --import-ownertrust (Join-Path $skDir 'ownertrust.txt') 2>&1 | Out-Null
            foreach ($k in $signingKeys.keys) {
                & $gpgExe --batch --list-secret-keys $k 2>&1 | Out-Null
                if ($LASTEXITCODE -ne 0) { throw ('public key imported but gpg lists no secret key for ' + $k) }
            }
        }
    }
}

# Register from objects instead of importing task XML. Task XML embeds a machine
# SID, while this contract binds the current user at restore time.
if ($IsWindows) {
    $cpaService = $product.tasks.cliProxyApi
    $cpaLauncher = Expand-Token $cpaService.launcher $manifest
    $taskDisplay = $cpaService.taskPath + $cpaService.taskName
    $taskPlan = 'Register-ScheduledTask ' + $taskDisplay + ' via wscript.exe /b /nologo "' + $cpaLauncher + '"; trigger=' + $cpaService.trigger + '; hidden=' + $cpaService.hidden + '; restart=' + $cpaService.restartCount + '/' + $cpaService.restartInterval
    Invoke-Step $taskPlan {
        & (Join-Path $PSScriptRoot 'repair-service.ps1')
        $servicePort = [int]($manifest.cliProxyApi.listen.Split(':')[-1])
        if (-not (Get-NetTCPConnection -LocalPort $servicePort -State Listen -ErrorAction SilentlyContinue)) {
            & (Join-Path $PSScriptRoot 'repair-service.ps1') -Start
        }
    }
    Invoke-Step ('Register-ScheduledTask \' + $product.tasks.omoShims.taskName + ' (omo shim repair at logon and hourly)') {
        & (Join-Path $PSScriptRoot 'repair-omo-shim-task.ps1')
    }
    Invoke-Step ('Register-ScheduledTask \' + $product.tasks.skillLinks.taskName + ' (checkout skill junctions at logon and hourly)') {
        & (Join-Path $PSScriptRoot 'repair-skill-links-task.ps1')
    }
} else {
    Write-Skip 'cli-proxy-api scheduled task (Windows only)'
}

# ---------------------------------------------------------------- 7. plugins
Write-Step '7/9 Plugins / marketplaces'
if ($SkipInstall) { Write-Skip 'plugin installs (-SkipInstall)' }
else {
    # Claude reports what it already has, so only missing marketplaces and plugins are added.
    $haveMarkets = @(); $havePlugins = @()
    if (-not $DryRun -and (Get-Command 'claude' -ErrorAction SilentlyContinue)) {
        try { $haveMarkets = @((& claude plugin marketplace list --json 2>$null | Out-String | ConvertFrom-Json) | ForEach-Object name) } catch { }
        try { $havePlugins = @((& claude plugin list --json 2>$null | Out-String | ConvertFrom-Json) | ForEach-Object id) } catch { }
    }
    foreach ($p in $manifest.claudePlugins.marketplaces.PSObject.Properties) {
        if ($haveMarkets -contains $p.Name) { Write-Ok ('claude marketplace ' + $p.Name + ' (added)'); continue }
        $spec = $p.Value -replace '^github:', '' -replace '^git:', ''
        Invoke-Tool -Exe 'claude' -ToolArgs @('plugin', 'marketplace', 'add', $spec) -Label ('claude marketplace add ' + $p.Name)
    }
    foreach ($id in $manifest.claudePlugins.enabled) {
        if ($havePlugins -contains $id) { Write-Ok ('claude plugin ' + $id + ' (installed)'); continue }
        Invoke-Tool -Exe 'claude' -ToolArgs @('plugin', 'install', $id) -Label ('claude plugin install ' + $id)
    }
    # Local marketplaces come back with config.toml; remote ones are kept per ChatGPT
    # account, so the signed-in account gains whichever of the manifest's it lacks.
    $haveCodex = if ($DryRun) { ,@() } else { Get-CodexInstalledPlugins }
    if ($null -eq $haveCodex) { Write-Skip 'codex remote plugins (codex not on PATH)' }
    else {
        foreach ($id in $manifest.codexPlugins.remote) {
            if ($haveCodex -contains $id) { Write-Ok ('codex plugin ' + $id + ' (installed)'); continue }
            Invoke-Tool -Exe 'codex' -ToolArgs @('plugin', 'add', $id) -Label ('codex plugin add ' + $id)
        }
    }
    Write-Info 'omo@sisyphuslabs is fetched by Codex on next launch; pull it now with: codex plugin marketplace upgrade sisyphuslabs, then codex plugin add omo@sisyphuslabs'
}

# ------------------------------------------------------------------- 8. skills
Write-Step '8/9 Skill packages'
if ($SkipInstall) { Write-Skip 'skill packages (-SkipInstall)' }
else {
    # The skills lock records each installed source; a source already in it is kept,
    # and moving it to a newer version is skillInstall.update, a separate command.
    $lockPath = Join-Path $localHome '.agents/.skill-lock.json'
    $haveSources = @()
    if (Test-Path -LiteralPath $lockPath) {
        try { $haveSources = @((Get-Content -LiteralPath $lockPath -Raw | ConvertFrom-Json).skills.PSObject.Properties.Value | ForEach-Object { ($_.sourceUrl -replace '\.git$', '').TrimEnd('/') } | Sort-Object -Unique) } catch { }
    }
    foreach ($pkg in $manifest.skillPackages) {
        if ($haveSources -contains $pkg.source.TrimEnd('/')) { Write-Ok ('skills ' + $pkg.source + ' (installed)'); continue }
        $skillArgs = $manifest.skillInstall.args | ForEach-Object { $_.Replace('<source>', $pkg.source) }
        Invoke-Tool -Exe 'npx' -ToolArgs (@('-y', 'skills@latest') + $skillArgs) -Label ('skills add ' + $pkg.source)
    }
    Write-Info $manifest.skillInstall.note
}

# Derived artifacts: reproduced from their real source instead of snapshotted.
# ~/.re0 is a deploy copy of the npm package's runtime scripts and nothing else
# recreates it, so bootstrap does.
Write-Step '8b/9 Derived artifacts'
if ($SkipInstall) { Write-Skip 'derived artifacts (-SkipInstall)' }
elseif ($DryRun) { $manifest.derived.artifacts | ForEach-Object { Write-Info ('DRYRUN derive ' + $_.live + ' <- ' + $_.from) } }
else {
    $npmRoot = (& npm root -g 2>$null | Out-String).Trim()
    $ptSrc = Join-Path $npmRoot 'paperthin/scripts/runtime'
    if (-not (Test-Path $ptSrc)) { $ptSrc = Join-Path $npmRoot 'paperthin/scripts' }
    $ptDest = Join-Path $localHome '.re0'
    if (Test-Path $ptSrc) {
        Invoke-Step ('derive ' + $ptDest) {
            New-Item -ItemType Directory -Force -Path $ptDest | Out-Null
            foreach ($n in @('catalog.cjs', 'session-check.cjs', 'opencode-discovery.js')) {
                $null = Copy-FileIfChanged -Source (Join-Path $ptSrc $n) -Destination (Join-Path $ptDest $n)
            }
        }
    } else { Write-Skip 'paperthin runtime (npm paperthin not installed)' }
    Invoke-Tool -Exe 'slides-grab' -ToolArgs @('install-runtime') -Label 'slides-grab install-runtime (claude/codex agents)'
    $manifest.derived.artifacts | ForEach-Object { Write-Info ($_.live + '  <- ' + $_.how) }
}

# ---------------------------------------------------------------- 9. opencodex desktop
Write-Step '9/9 opencodex (ocx)'
Write-Info ('desktop launch: ' + $manifest.opencodex.desktopLaunch)
Write-Info ('control CLI:    ' + $manifest.opencodex.cli)
Write-Info ('codex talks to OpenCodex Desktop at http://127.0.0.1:' + $manifest.opencodex.port + '/v1 ; OCX talks to cli-proxy-api at ' + $manifest.opencodex.cpaBaseUrl)
if (-not $SkipInstall) {
    if (Get-Command $manifest.opencodex.desktopExecutable -ErrorAction SilentlyContinue) { Write-Ok 'OpenCodex Desktop detected' }
    else { Write-Skip ('OpenCodex Desktop not on PATH; launch ' + $manifest.opencodex.desktopLaunch + ' from its installed app') }
}
foreach ($app in $manifest.desktopApps) {
    $found = [bool](Get-Command $app.command -ErrorAction SilentlyContinue)
    if ($found) { Write-Ok ($app.id + ' detected') }
    elseif ($app.optional) { Write-Skip ($app.id + ' not installed') }
    else { Write-Info ($app.id + ' is represented by its config; executable detection is deferred to the desktop app') }
}
if ($SkipInstall) { Write-Skip 'VS Code extensions (-SkipInstall)' }
if (-not $SkipInstall -and (Get-Command gh -ErrorAction SilentlyContinue)) {
    foreach ($ext in $manifest.ghExtensions) { Invoke-Tool -Exe 'gh' -ToolArgs @('extension', 'install', $ext) -Label ('gh extension install ' + $ext) }
}
if (-not $SkipInstall) {
    $installers = @{
        uvTools          = @('uv', @('tool', 'install'))
        rustupToolchains = @('rustup', @('toolchain', 'install'))
        chocoPackages    = @('choco', @('install', '-y'))
        dotnetTools      = @('dotnet', @('tool', 'install', '-g'))
    }
    foreach ($key in $installers.Keys) {
        $exe, $toolArgs = $installers[$key]
        foreach ($pkg in $manifest.packageLists.$key) { Invoke-Tool -Exe $exe -ToolArgs ($toolArgs + $pkg) -Label ($exe + ' ' + ($toolArgs -join ' ') + ' ' + $pkg) }
    }
}
elseif (-not (Get-Command code -ErrorAction SilentlyContinue)) { Write-Skip ('VS Code extensions (' + @($manifest.vscodeExtensions).Count + ' listed; VS Code not installed)') }
else {
    $haveExtensions = if ($DryRun) { @() } else { @(& code --list-extensions 2>$null | ForEach-Object { $_.ToLowerInvariant() }) }
    foreach ($ext in $manifest.vscodeExtensions) {
        if ($haveExtensions -contains $ext) { continue }
        Invoke-Tool -Exe 'code' -ToolArgs @('--install-extension', $ext) -Label ('code --install-extension ' + $ext)
    }
    Write-Ok ('VS Code extensions (' + @($manifest.vscodeExtensions).Count + ' listed)')
}

Write-Step 'Result'
if ($errors.Count -eq 0) {
    Write-Host 'BOOTSTRAP OK' -ForegroundColor Green
    Write-Info 'Next: 1) verify cli-proxy-api task  2) open OpenCodex Desktop  3) launch Codex / Claude / editor clients'
    exit 0
}
Write-Host ('BOOTSTRAP INCOMPLETE - ' + $errors.Count + ' issue(s):') -ForegroundColor Red
$errors | ForEach-Object { Write-Host ('  - ' + $_) -ForegroundColor Red }
exit 1
