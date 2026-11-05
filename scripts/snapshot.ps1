#!/usr/bin/env pwsh
<#
.SYNOPSIS
  Captures the live agentic-coding config from THIS machine into the repo.
.DESCRIPTION
  Copies every file/dir listed in manifest.json out of the live locations into configs/,
  rewriting this machine's home path to the portable {{HOME}} token where marked.
  Run this on the machine that is the source of truth, then commit + push.
#>
[CmdletBinding()]
param([switch]$IncludeSecrets, [string]$DataRoot)

. (Join-Path $PSScriptRoot 'common.ps1')
if ($DataRoot) { Set-DataRoot $DataRoot }

$manifest = Get-ProfileManifest
$root = Get-DataRoot
$snapshotRefused = $false

function Save-Snapshot {
    param([string]$LivePath, [string]$RepoRelative, [bool]$Rewrite)
    $dest = Join-Path $root $RepoRelative
    New-Item -ItemType Directory -Force -Path (Split-Path -Parent $dest) | Out-Null
    if ($Rewrite) {
        $f = Read-TextFile $LivePath
        Write-TextFile -Path $dest -Text (ConvertTo-Portable $f.Text) -Encoding $f.Encoding
    } else {
        $null = Copy-FileIfChanged -Source $LivePath -Destination $dest
    }
}

# Directories are snapshotted recursively; every text file inside is tokenized on
# the way in. Skipping this is what let the username leak out of the opencodex
# service files, which live in a dir entry rather than a file entry. Every file it
# keeps is recorded in $Kept so the caller can delete only what left the source.
function Save-Tree {
    param([string]$LiveRoot, [string]$DestRoot, [string[]]$Filter, [System.Collections.Generic.HashSet[string]]$Kept)
    $Filter | ForEach-Object { Get-ChildItem -LiteralPath $LiveRoot -Force -Filter $_ } | Sort-Object FullName -Unique | ForEach-Object {
        $target = Join-Path $DestRoot $_.Name
        if ($_.PSIsContainer) {
            New-Item -ItemType Directory -Force -Path $target | Out-Null
            Save-Tree -LiveRoot $_.FullName -DestRoot $target -Filter $Filter -Kept $Kept
            return
        }
        $null = $Kept.Add($target)
        if (Test-TextFile $_.FullName) {
            $f = Read-TextFile $_.FullName
            Write-TextFile -Path $target -Text (ConvertTo-Portable $f.Text) -Encoding $f.Encoding
        } else {
            $null = Copy-FileIfChanged -Source $_.FullName -Destination $target
        }
    }
}

# An optional source removed from this machine takes its snapshot copy with it;
# the entry stays so a machine that still has the tool captures it again.
function Remove-StaleCopy {
    param([string]$RepoRelative)
    $copy = Join-Path $root $RepoRelative
    if (Test-Path -LiteralPath $copy) { Remove-Item -LiteralPath $copy -Recurse -Force; Write-Info ('REMOVED ' + $RepoRelative + ' (gone from this machine)') }
    else { Write-Skip ($RepoRelative + ' (not on this machine)') }
}

Write-Step 'Files'
foreach ($f in $manifest.files) {
    $live = Expand-Token $f.live $manifest
    $optional = ($f.PSObject.Properties.Name -contains 'optional') -and $f.optional
    $winOnly = ($f.PSObject.Properties.Name -contains 'windowsOnly') -and $f.windowsOnly
    if ($winOnly -and -not $IsWindows) { Write-Skip ($f.repo + ' (windows only)'); continue }
    if ($f.repo -like 'secrets/*' -and -not $IncludeSecrets) { Write-Skip ($f.repo + ' (use -IncludeSecrets)'); continue }
    # An entry naming omit or only keeps part of a file that also holds account or device state
    # (~/.claude.json, Aside's settings); a whole-file copy would carry that state into the
    # profile, so agenv save, which applies both, is the one capture for it.
    if (@('omit', 'only') | Where-Object { $f.PSObject.Properties.Name -contains $_ }) { Write-Skip ($f.repo + ' (omit/only: captured by agenv save)'); continue }
    if (-not (Test-Path $live)) {
        if ($optional) { Remove-StaleCopy $f.repo } else { Write-Fail ('missing live source: ' + $live + '; restore it or remove its manifest entry') }
        continue
    }
    # Refuse to capture a cap-lowering override: this copy is how a leftover
    # max_tokens 24 once reached the repo as the source of truth.
    if ($f.repo -eq 'configs/cli-proxy-api/config.yaml') {
        $capViolations = @(Get-CpaOutputCapViolations (Get-Content $live -Raw -Encoding UTF8))
        if ($capViolations.Count -gt 0) {
            Write-Fail ($f.repo + ' not captured; fix the live file first')
            $capViolations | ForEach-Object { Write-Info $_ }
            $script:snapshotRefused = $true
            continue
        }
    }
    $rewrite = ($f.PSObject.Properties.Name -contains 'rewritePaths') -and $f.rewritePaths
    Save-Snapshot -LivePath $live -RepoRelative $f.repo -Rewrite:$rewrite
    Write-Ok $f.repo
}

Write-Step 'Directories'
foreach ($d in $manifest.dirs) {
    $live = Expand-Token $d.live $manifest
    $optional = ($d.PSObject.Properties.Name -contains 'optional') -and $d.optional
    $isSecret = $d.repo -like 'secrets/*'
    if ($isSecret -and -not $IncludeSecrets) { Write-Skip ($d.repo + ' (use -IncludeSecrets)'); continue }
    if (-not (Test-Path $live)) {
        if ($optional) { Remove-StaleCopy $d.repo } else { Write-Fail ('missing live dir: ' + $live + '; restore it or remove its manifest entry') }
        continue
    }
    $dest = Join-Path $root $d.repo
    New-Item -ItemType Directory -Force -Path $dest | Out-Null
    $filter = if ($d.PSObject.Properties.Name -contains 'include') { [string[]]$d.include } else { @('*') }
    # Sync in place: unchanged files keep their bytes, and only a file that left the
    # live source is deleted, so a half-finished run never leaves the repo emptier.
    $kept = [System.Collections.Generic.HashSet[string]]::new([System.StringComparer]::OrdinalIgnoreCase)
    Save-Tree -LiveRoot $live -DestRoot $dest -Filter $filter -Kept $kept
    Get-ChildItem -LiteralPath $dest -Recurse -File -Force | Where-Object { -not $kept.Contains($_.FullName) } | Remove-Item -Force
    Get-ChildItem -LiteralPath $dest -Recurse -Directory -Force | Sort-Object { - $_.FullName.Length } | Where-Object { -not (Get-ChildItem -LiteralPath $_.FullName -Force) } | Remove-Item -Force
    Write-Ok ($d.repo + '  <- ' + $live)
}

Write-Step 'GPG signing key'
if ($manifest.PSObject.Properties['signingKeys']) { Write-Skip 'signing keys (signingKeys: captured by agenv save --include-secrets)' }
elseif (-not $IncludeSecrets) { Write-Skip 'signing key (use -IncludeSecrets)' }
else {
    $gpgExe = if ($IsWindows -and (Test-Path $manifest.git.gpgProgram.windows)) { $manifest.git.gpgProgram.windows } else { 'gpg' }
    $keyDir = Join-Path $root $manifest.git.keyDir
    if (-not (Get-Command $gpgExe -ErrorAction SilentlyContinue)) { Write-Skip 'signing key (gpg not found)' }
    else {
        New-Item -ItemType Directory -Force -Path $keyDir | Out-Null
        $key = $manifest.git.config.'user.signingkey'
        $secretFile = Join-Path $keyDir 'signing-key.asc'
        $publicFresh = Join-Path $keyDir 'public-key.asc.new'
        & $gpgExe --batch --yes --output $publicFresh --export --armor $key
        if ((Test-Path $publicFresh) -and (Get-Item $publicFresh).Length -gt 0) { $null = Copy-FileIfChanged -Source $publicFresh -Destination (Join-Path $keyDir 'public-key.asc') }
        Remove-Item -LiteralPath $publicFresh -Force -ErrorAction SilentlyContinue
        # Exporting a secret key asks gpg-agent for the passphrase, and an unanswered
        # prompt times out per subkey: gpg then writes a file missing that subkey and
        # exits 0. So the export runs only when the committed file does not already
        # hold every secret key the keyring has, and its result replaces the file only
        # when it holds them all.
        # --show-keys lists a subkey whose secret half is missing, so a file is read
        # packet by packet: only a secret key or secret subkey packet counts.
        $fileIds = { param($path)
            if (-not (Test-Path $path)) { return @() }
            $secret = $false
            @(& $gpgExe --batch --list-packets $path 2>$null | ForEach-Object {
                if ($_ -match '^:') { $secret = $_ -match '^:secret (sub )?key packet:' }
                elseif ($secret -and $_ -match 'keyid: ([0-9A-F]{16})') { $Matches[1]; $secret = $false }
            }) | Sort-Object -Unique }
        $want = @(& $gpgExe --batch --with-colons --list-secret-keys $key 2>$null | Where-Object { $_ -match '^(sec|ssb):' } | ForEach-Object { ($_ -split ':')[4] }) | Sort-Object -Unique
        $have = & $fileIds $secretFile
        if (-not (Compare-Object @($want) @($have))) { Write-Ok ($manifest.git.keyDir + '/signing-key.asc unchanged (' + $want.Count + ' secret keys)') }
        else {
            $fresh = $secretFile + '.new'
            & $gpgExe --yes --output $fresh --export-secret-keys --armor $key
            $got = & $fileIds $fresh
            if (Compare-Object @($want) @($got)) {
                Remove-Item -LiteralPath $fresh -Force -ErrorAction SilentlyContinue
                Write-Fail ('signing key export held ' + $got.Count + ' of ' + $want.Count + ' secret keys (passphrase prompt unanswered?); kept ' + $manifest.git.keyDir + '/signing-key.asc')
            } else { Move-Item -LiteralPath $fresh -Destination $secretFile -Force }
        }
        # The ownertrust export opens with a comment stamped with the export time, so the
        # file is rewritten only when a trust value changed.
        $trustFile = Join-Path $keyDir 'ownertrust.txt'
        $trust = @(& $gpgExe --batch --yes --export-ownertrust)
        $values = { param($lines) @($lines | Where-Object { $_ -notmatch '^#' }) -join "`n" }
        if (-not (Test-Path $trustFile) -or (& $values $trust) -ne (& $values (Get-Content $trustFile))) { $trust | Set-Content -Path $trustFile -Encoding ascii }
        Write-Ok ($manifest.git.keyDir + '  <- gpg ' + $key)
    }
}

# This machine is the source of truth, so every inventory list the manifest keeps
# follows it both ways: a version that moved is re-pinned and a package, plugin or
# file removed here leaves the snapshot too. Only declared npm globals are tracked;
# a global installed by hand joins the manifest when someone adds it on purpose.
Write-Step 'npm globals (manifest follows this machine)'
$deps = $null
try { $deps = (& npm ls -g --depth=0 --json 2>$null | Out-String | ConvertFrom-Json).dependencies } catch { }
if ($deps) {
    $pins = foreach ($pkg in $manifest.npmGlobals) {
        $name = $pkg.Substring(0, $pkg.LastIndexOf('@'))
        $prop = $deps.PSObject.Properties[$name]
        if ($prop) { $name + '@' + $prop.Value.version }
    }
    Set-ManifestList -ManifestPath (Join-Path $root 'manifest.json') -Path @('npmGlobals') -Values $pins
    Write-Ok 'npmGlobals'
} else { Write-Fail 'npm globals (npm ls -g failed; manifest left as it was)' }

Write-Step 'Plugins (manifest follows this machine)'
$codexSnapshot = Join-Path $root 'configs/codex/config.toml'
if (Test-Path $codexSnapshot) {
    $toml = Get-Content $codexSnapshot -Raw -Encoding UTF8
    Set-ManifestList -ManifestPath (Join-Path $root 'manifest.json') -Path @('codexPlugins', 'enabled') -Values @([regex]::Matches($toml, '(?m)^\[plugins\."([^"]+)"\]') | ForEach-Object { $_.Groups[1].Value })
    Write-Ok 'codexPlugins.enabled'
}
$installedCodex = Get-CodexInstalledPlugins
if ($null -ne $installedCodex) {
    Set-ManifestList -ManifestPath (Join-Path $root 'manifest.json') -Path @('codexPlugins', 'remote') -Values @($installedCodex | Where-Object { $_ -like '*@openai-curated-remote' })
    Write-Ok 'codexPlugins.remote'
} else { Write-Skip 'codexPlugins.remote (codex plugin list unavailable)' }
$claudeSnapshot = Join-Path $root 'configs/claude/settings.json'
if (Test-Path $claudeSnapshot) {
    $claudeCfg = Get-Content $claudeSnapshot -Raw -Encoding UTF8 | ConvertFrom-Json
    Set-ManifestList -ManifestPath (Join-Path $root 'manifest.json') -Path @('claudePlugins', 'enabled') -Values @($claudeCfg.enabledPlugins.PSObject.Properties | Where-Object { $_.Value } | ForEach-Object { $_.Name })
    Write-Ok 'claudePlugins.enabled'
}

Write-Step 'Editor extensions (manifest follows this machine)'
# Each package manager answers its own inventory; a list follows the machine both
# ways like the npm and plugin lists, and a manager not installed here is skipped.
$packageReaders = [ordered]@{
    uvTools          = @{ Exe = 'uv';     Read = { @(& uv tool list 2>$null | Where-Object { $_ -match '^[A-Za-z0-9]' } | ForEach-Object { ($_ -split ' ')[0] }) } }
    rustupToolchains = @{ Exe = 'rustup'; Read = { @(& rustup toolchain list 2>$null | ForEach-Object { ($_ -split ' ')[0] }) } }
    chocoPackages    = @{ Exe = 'choco';  Read = { @(& choco list --limit-output 2>$null | ForEach-Object { ($_ -split '\|')[0] } | Where-Object { $_ -notin @('chocolatey') }) } }
    dotnetTools      = @{ Exe = 'dotnet'; Read = { @(& dotnet tool list -g 2>$null | Select-Object -Skip 2 | ForEach-Object { ($_ -split '\s+')[0] }) } }
}
foreach ($key in $packageReaders.Keys) {
    $reader = $packageReaders[$key]
    if (-not (Get-Command $reader.Exe -ErrorAction SilentlyContinue)) { Write-Skip ($key + ' (' + $reader.Exe + ' not installed)'); continue }
    $values = & $reader.Read
    if ($LASTEXITCODE -ne 0) { Write-Fail ($key + ' (' + $reader.Exe + ' list failed; manifest left as it was)'); continue }
    Set-ManifestList -ManifestPath (Join-Path $root 'manifest.json') -Path @('packageLists', $key) -Values $values
    Write-Ok ($key + ' (' + @($values).Count + ')')
}
if (Get-Command gh -ErrorAction SilentlyContinue) {
    $ghLines = @(& gh extension list 2>$null)
    if ($LASTEXITCODE -eq 0) {
        Set-ManifestList -ManifestPath (Join-Path $root 'manifest.json') -Path @('ghExtensions') -Values @($ghLines | ForEach-Object { ($_ -split '\t')[1] } | Where-Object { $_ })
        Write-Ok ('ghExtensions (' + $ghLines.Count + ')')
    } else { Write-Fail 'ghExtensions (gh extension list failed; manifest left as it was)' }
} else { Write-Skip 'ghExtensions (gh not installed)' }
if (Get-Command code -ErrorAction SilentlyContinue) {
    $extensions = @(& code --list-extensions 2>$null | ForEach-Object { $_.ToLowerInvariant() })
    if ($LASTEXITCODE -eq 0) {
        Set-ManifestList -ManifestPath (Join-Path $root 'manifest.json') -Path @('vscodeExtensions') -Values $extensions
        Write-Ok ('vscodeExtensions (' + $extensions.Count + ')')
    } else { Write-Fail 'vscodeExtensions (code --list-extensions failed; manifest left as it was)' }
} else { Write-Skip 'vscodeExtensions (VS Code not installed)' }

Write-Step 'Done'
if ($snapshotRefused) { Write-Fail 'snapshot incomplete: a live file failed its invariant (see above)'; exit 1 }
Write-Info 'Review the diff, then commit + push. Restore elsewhere with scripts/bootstrap.ps1 (or bootstrap.sh).'
