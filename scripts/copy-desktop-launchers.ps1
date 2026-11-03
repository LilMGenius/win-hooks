#!/usr/bin/env pwsh
[CmdletBinding()]
param([switch]$DryRun, [switch]$Shortcut, [string]$DesktopPath)

$ErrorActionPreference = 'Stop'

. (Join-Path $PSScriptRoot 'common.ps1')

$manifest = Get-ProductManifest
$root = Get-ApplicationRoot
$desktop = if ($DesktopPath) {
    $DesktopPath
} elseif ($IsWindows) {
    [Environment]::GetFolderPath('DesktopDirectory')
} elseif (Get-Command xdg-user-dir -ErrorAction SilentlyContinue) {
    (& xdg-user-dir DESKTOP).Trim()
} else {
    Join-Path (Get-LocalHome) 'Desktop'
}
if (-not $DryRun) { New-Item -ItemType Directory -Force -Path $desktop | Out-Null }

# On Windows each launcher is a hardlink to its checkout file, so the Desktop entry is a
# real .cmd that changes with the checkout. The identity test mirrors
# ~/Desktop/paperthin-dev/skills/breadth/ssotize-local/scripts/identity.mjs: equal bytes
# are not identity, only the same volume serial and file ID are.
function Get-FileIdentity([string]$Path) {
    $item = Get-Item -LiteralPath $Path -Force
    if ($item.PSIsContainer -or $item.LinkType -in @('SymbolicLink', 'Junction')) { return $null }
    $out = & fsutil file queryFileID $Path 2>$null
    if ($LASTEXITCODE -ne 0) { return $null }
    $volume = ([IO.Path]::GetPathRoot([IO.Path]::GetFullPath($Path))).ToUpperInvariant()
    return $volume + ($out -join '').Trim()
}

# A git checkout replaces a launcher with a new file, which severs the Desktop hardlink and
# leaves the Desktop holding an earlier version. Bytes that match any committed version of the
# launcher are ours to relink; anything else is someone's edit and stops the install.
function Test-KnownLauncherBytes([string]$Path, [string]$RepoPath) {
    $blob = (& git -C $root hash-object --path $RepoPath -- $Path 2>$null)
    if ($LASTEXITCODE -ne 0 -or -not $blob) { return $false }
    $history = & git -C $root log --format= --raw --no-abbrev -- $RepoPath 2>$null
    return [bool]($history | Where-Object { $_ -match (' ' + [regex]::Escape($blob.Trim()) + ' ') })
}

function Install-WindowsLauncher([string]$Source, [string]$RepoPath, [string]$Destination) {
    $shell = New-Object -ComObject WScript.Shell
    $shortcut = [IO.Path]::ChangeExtension($Destination, '.lnk')
    $staleShortcut = (Test-Path -LiteralPath $shortcut) -and $shell.CreateShortcut($shortcut).TargetPath -eq $Source
    if (Test-Path -LiteralPath $Destination) {
        $sourceId = Get-FileIdentity $Source
        if ($sourceId -and (Get-FileIdentity $Destination) -eq $sourceId) {
            if ($staleShortcut) { Remove-Item -LiteralPath $shortcut }
            Write-Ok ('desktop launcher: ' + $Destination + ' (unchanged)')
            return
        }
        $same = (Get-FileHash -LiteralPath $Source).Hash -eq (Get-FileHash -LiteralPath $Destination).Hash
        if (-not $same -and -not (Test-KnownLauncherBytes $Destination $RepoPath)) {
            throw ('desktop launcher differs from every committed ' + $RepoPath + '; review and remove it: ' + $Destination)
        }
    }
    if ([IO.Path]::GetPathRoot([IO.Path]::GetFullPath($Source)) -ne [IO.Path]::GetPathRoot([IO.Path]::GetFullPath($Destination))) {
        throw ('a hardlink needs the Desktop on the checkout volume: ' + $Destination)
    }
    # Stage beside the target and swap only after the stage proves identity, so a failed
    # link leaves the previous entry in place.
    $staged = $Destination + '.agenv-new'
    if (Test-Path -LiteralPath $staged) { Remove-Item -LiteralPath $staged }
    New-Item -ItemType HardLink -Path $staged -Target $Source | Out-Null
    if ((Get-FileIdentity $staged) -ne (Get-FileIdentity $Source)) { Remove-Item -LiteralPath $staged; throw 'Launcher hardlink verification failed' }
    Move-Item -LiteralPath $staged -Destination $Destination -Force
    if ((Get-FileIdentity $Destination) -ne (Get-FileIdentity $Source)) { throw 'Launcher hardlink verification failed' }
    if ($staleShortcut) { Remove-Item -LiteralPath $shortcut }
    Write-Ok ('desktop launcher: ' + $Destination + ' (hardlink)')
}

foreach ($pair in $manifest.desktopLaunchers) {
    $sourceName = if ($IsWindows) { $pair.windows } else { $pair.posix }
    $source = Join-Path $root $sourceName
    $destination = Join-Path $desktop (Split-Path -Leaf $source)

    if (-not (Test-Path -LiteralPath $source)) { throw "launcher source missing: $sourceName" }
    if ($DryRun) {
        Write-Info ('DRYRUN ' + $(if ($IsWindows) { 'hardlink ' } else { 'install ' }) + $sourceName + ' -> ' + $destination)
        continue
    }

    if ($IsWindows) {
        Install-WindowsLauncher -Source $source -RepoPath $sourceName -Destination $destination
        continue
    } elseif ($Shortcut) {
        # Launch the original shell file, not a symlink whose BASH_SOURCE would point at Desktop.
        $escapedQuote = "'" + '"' + "'" + '"' + "'"
        $quotedSource = "'" + $source.Replace("'", $escapedQuote) + "'"
        $null = Set-FileBytes -Path $destination -Bytes ([Text.UTF8Encoding]::new($false).GetBytes("#!/bin/bash`nexec /bin/bash $quotedSource `"`$@`"`n"))
    } else {
        $null = Copy-FileIfChanged -Source $source -Destination $destination
        if ((Get-FileHash -LiteralPath $source).Hash -ne (Get-FileHash -LiteralPath $destination).Hash) { throw 'Launcher copy verification failed' }
    }
    if (-not $IsWindows) { & chmod +x -- $destination; if ($LASTEXITCODE -ne 0) { throw 'Launcher executable permission failed' } }
    Write-Ok ('desktop launcher: ' + $destination)
}
