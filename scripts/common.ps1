Set-StrictMode -Version Latest

# Two roots, never one. The application root holds what the product ships (scripts,
# launchers, skills, schemas and the product manifest) and is found from this file's
# location. The data root holds one person's profile (their manifest, configs and
# secrets) and is named by the caller, through -DataRoot or the variable the product
# manifest declares; nothing reads a profile from the application root or by guessing.
$script:ApplicationRoot = Split-Path -Parent $PSScriptRoot
if (-not (Get-Variable -Name AgenvDataRoot -Scope Script -ErrorAction SilentlyContinue)) { $script:AgenvDataRoot = $null }

function Get-ApplicationRoot { $script:ApplicationRoot }

function Get-ProductManifest {
    Get-Content (Join-Path $script:ApplicationRoot 'manifest.json') -Raw -Encoding UTF8 | ConvertFrom-Json
}

# Child scripts run in their own scope, so the selection is also exported to the
# process environment they inherit.
function Set-DataRoot {
    param([Parameter(Mandatory)][string]$Path)
    $full = [IO.Path]::GetFullPath($Path, (Get-Location).ProviderPath)
    if (-not (Test-Path -LiteralPath (Join-Path $full 'manifest.json') -PathType Leaf)) { throw ('no profile manifest.json in data root: ' + $full) }
    $script:AgenvDataRoot = $full
    [Environment]::SetEnvironmentVariable((Get-ProductManifest).dataRootVariable, $full, 'Process')
}

function Test-DataRoot {
    return [bool]($script:AgenvDataRoot -or [Environment]::GetEnvironmentVariable((Get-ProductManifest).dataRootVariable))
}

function Get-DataRoot {
    if ($script:AgenvDataRoot) { return $script:AgenvDataRoot }
    $variable = (Get-ProductManifest).dataRootVariable
    $named = [Environment]::GetEnvironmentVariable($variable)
    if (-not $named) { throw ('no profile data root: pass -DataRoot or set ' + $variable + ' to the checkout holding your profile manifest.json') }
    if (-not [IO.Path]::IsPathFullyQualified($named)) { throw ($variable + ' must be an absolute path: ' + $named) }
    Set-DataRoot $named
    return $script:AgenvDataRoot
}

function Get-ProfileManifest {
    Get-Content (Join-Path (Get-DataRoot) 'manifest.json') -Raw -Encoding UTF8 | ConvertFrom-Json
}

# Both skill tasks use the profile's declared sources and the same token rules.
function Get-SkillLinkSources($Manifest) {
    $links = $Manifest.PSObject.Properties.Match('skillLinks') | Select-Object -ExpandProperty Value
    if ($links) {
        $links.PSObject.Properties.Match('sources') | Select-Object -ExpandProperty Value | ForEach-Object { Expand-Token $_ $Manifest }
    }
}

# Build a hidden task action without passing profile values through Windows command-line quoting.
function New-HiddenPowerShellArguments([string]$Command) {
    $encoded = [Convert]::ToBase64String([Text.Encoding]::Unicode.GetBytes($Command))
    return '--headless "' + (Join-Path $PSHOME 'pwsh.exe') + '" -NoProfile -NonInteractive -EncodedCommand ' + $encoded
}

function ConvertTo-PowerShellLiteral([string]$Value) {
    return "'" + ($Value -replace "(['‘’‚‛])", '$1$1') + "'"
}

function Get-LocalHome {
    if ($env:USERPROFILE) { return $env:USERPROFILE.TrimEnd('\', '/') }
    return $env:HOME.TrimEnd('\', '/')
}

function Expand-Token {
    param([string]$Path, [object]$Manifest)
    $h = Get-LocalHome
    $out = $Path.Replace('{HOME}', $h)
    if ($out -like '*{CLI_PROXY_API_HOME}*') {
        $cp = Get-CliProxyHome $Manifest
        $out = $out.Replace('{CLI_PROXY_API_HOME}', $cp)
    }
    if ($IsWindows) { $out = $out.Replace('/', '\') }
    return $out
}

function Get-CliProxyHome {
    param([object]$Manifest)
    # The manifest owns the release path. A stale user environment variable is
    # an input bootstrap repairs, not an override that can redirect the restore.
    return (Get-ManifestEnvValue $Manifest 'CLI_PROXY_API_HOME')
}

# A manifest env value shaped for one platform declares its counterpart under
# the same name plus _POSIX. Resolving the pair here keeps every call site free
# of an OS branch, so adding a platform-specific variable costs one manifest key.
# Posix defaults to the running host and is a parameter because $IsWindows is a
# read-only automatic: without it the branch cannot be exercised from the other
# platform, and an unmeasurable branch is where the missing sibling hid.
function Get-ManifestEnvValue {
    param([object]$Manifest, [string]$Name, [Nullable[bool]]$Posix = $null)
    if ($null -eq $Posix) { $Posix = -not $IsWindows }
    $sibling = $Name + '_POSIX'
    $key = if ($Posix -and $Manifest.env.PSObject.Properties[$sibling]) { $sibling } else { $Name }
    return (Expand-Token $Manifest.env.$key $Manifest)
}

# The _POSIX entries are alternates of a canonical name, not variables of their
# own, so restoring iterates the canonical names only.
function Get-ManifestEnvNames {
    param([object]$Manifest)
    return @($Manifest.env.PSObject.Properties.Name | Where-Object { $_ -notmatch '_POSIX\z' })
}

function Get-UserTempRoots {
    $profileDir = [Environment]::GetFolderPath('UserProfile')
    $key = [Microsoft.Win32.Registry]::CurrentUser.OpenSubKey('Environment')
    if (-not $key) { throw 'user environment registry key is missing' }
    try {
        $temps = @((Join-Path $profileDir 'AppData\Local\Temp'), (Join-Path ([Environment]::GetFolderPath('Windows')) 'Temp'), [IO.Path]::GetTempPath())
        $temps += @('TEMP', 'TMP' | ForEach-Object { [string]$key.GetValue($_, '', [Microsoft.Win32.RegistryValueOptions]::DoNotExpandEnvironmentNames) } | Where-Object { $_ } | ForEach-Object { $_ -ireplace '%USERPROFILE%', $profileDir })
        return @($temps | ForEach-Object { [IO.Path]::GetFullPath([Environment]::ExpandEnvironmentVariables($_)).TrimEnd('\', '/') + '\' } | Select-Object -Unique)
    } finally { $key.Close() }
}

function Test-UserEnvWrite {
    param([string]$Path)
    if (-not $IsWindows) { return $true }
    $profile = [Environment]::GetFolderPath('UserProfile')
    if (-not $profile -or -not $env:USERPROFILE -or [IO.Path]::GetFullPath($env:USERPROFILE).TrimEnd('\', '/') -ine [IO.Path]::GetFullPath($profile).TrimEnd('\', '/')) {
        Write-Host 'left user environment unchanged: USERPROFILE differs from the running user profile'
        return $false
    }
    if ($Path) {
        $full = [IO.Path]::GetFullPath($Path).TrimEnd('\', '/') + '\'
        foreach ($root in Get-UserTempRoots) {
            if ($full.StartsWith($root, [StringComparison]::OrdinalIgnoreCase)) {
                Write-Host ('left user PATH unchanged: ' + $Path + ' is inside the temp folder')
                return $false
            }
        }
    }
    return $true
}

function Get-UserEnvironmentValue([string]$Name) { [Environment]::GetEnvironmentVariable($Name, 'User') }
function Set-UserEnvironmentValue([string]$Name, [string]$Value) { [Environment]::SetEnvironmentVariable($Name, $Value, 'User') }

# PATH persistence is the one restore step with no mechanism shared by the three
# platforms: Windows keeps a User environment scope, POSIX keeps it in a shell rc
# file. Both shapes live here so bootstrap makes one call and manifest.pathEntries
# stays the only list. Returns the expanded entries so a caller can report them.
function Add-PathEntries {
    param([object]$Manifest)
    $entries = @($Manifest.pathEntries | ForEach-Object { Expand-Token $_ $Manifest })
    if ($IsWindows -and (Test-UserEnvWrite)) {
        foreach ($entry in $entries) { if (-not (Test-UserEnvWrite -Path $entry)) { return $entries } }
        $current = @(((Get-UserEnvironmentValue 'Path') -split ';') | Where-Object { $_ })
        # Only retire release directories belonging to this installer, never unrelated PATH entries.
        $proxyHome = Get-CliProxyHome $Manifest
        $storedProxyHome = Get-UserEnvironmentValue 'CLI_PROXY_API_HOME'
        $retired = @($current | Where-Object { $storedProxyHome -and $storedProxyHome.TrimEnd('\', '/') -ieq $proxyHome.TrimEnd('\', '/') -and $_.TrimEnd('\', '/') -match '[\\/]CLIProxyAPI_[0-9.]+_windows_(amd64|aarch64)$' -and $_.TrimEnd('\', '/') -ne $proxyHome.TrimEnd('\', '/') })
        $current = @($current | Where-Object { $retired -notcontains $_ })
        $normalized = @($current | ForEach-Object { $_.TrimEnd('\', '/') })
        $add = @($entries | Where-Object { $normalized -notcontains $_.TrimEnd('\', '/') -and (Test-UserEnvWrite -Path $_) })
        if ($add.Count -gt 0 -or $retired.Count -gt 0) {
            Set-UserEnvironmentValue 'Path' (($add + $current) -join ';')
        }
    } elseif (-not $IsWindows) {
        # One marker line makes the append idempotent without parsing the rc file.
        $marker = '# ' + (Get-ProductManifest).name + ' path entries'
        $block = @('', $marker) + @($entries | ForEach-Object { 'export PATH="' + $_ + ':$PATH"' })
        foreach ($rc in @('.zshrc', '.bashrc')) {
            $rcPath = Join-Path (Get-LocalHome) $rc
            if (-not (Test-Path $rcPath)) { continue }
            if ((Get-Content -LiteralPath $rcPath -Raw -Encoding UTF8) -like ('*' + $marker + '*')) { continue }
            Add-Content -LiteralPath $rcPath -Value ($block -join "`n") -Encoding UTF8
        }
    }
    $sep = [IO.Path]::PathSeparator
    foreach ($e in $entries) {
        if (($env:PATH -split $sep) -notcontains $e) { $env:PATH = $e + $sep + $env:PATH }
    }
    return $entries
}

# A home path is spelled many ways across config formats: JSON escapes the
# separator once (\\) and shell-in-JSON escapes it twice (\\\\), posix tools use /,
# some writers emit //, and casing varies (Codex lowercases project keys, VS Code
# lowercases only the drive letter). Enumerating those spellings by hand is what
# leaked the username before, so every spelling is DERIVED from this machine's
# home instead: {separator} x {casing}. Add a machine, get its spellings free.
$script:HomeSeparators = @(
    @{ Id = 'BS4'; Sep = '\\\\' },   # "\\\\" - a backslash inside a JSON-encoded shell string
    @{ Id = 'BS2'; Sep = '\\' },     # "\\"   - a backslash inside JSON
    @{ Id = 'FS2'; Sep = '//' },   # "//"   - doubled forward slash
    @{ Id = 'BS';  Sep = '\' },     # "\"    - native Windows
    @{ Id = 'FS';  Sep = '/' }     # "/"    - posix / URI style
)

# Lower-drive keeps the path body intact and lowercases only a leading "X:".
function ConvertTo-LowerDrive {
    param([string]$Path)
    if ($Path -match '^[A-Za-z]:') { return $Path.Substring(0, 2).ToLower() + $Path.Substring(2) }
    return $Path
}

$script:HomeCasings = @(
    @{ Id = '';    Apply = { param($s) $s } },
    @{ Id = 'LC';  Apply = { param($s) $s.ToLower() } },
    @{ Id = 'LCD'; Apply = { param($s) ConvertTo-LowerDrive $s } }
)

# Every (separator, casing) pair, longest spelling first so that a longer variant
# is never shadowed by a prefix of itself, and deduped so two spellings that
# collapse to the same string on this machine map to one stable token.
# The dedup set must be ORDINAL: a default PowerShell hashtable compares keys
# case-insensitively, which silently collapses every casing variant into one.
function Get-HomeTokenMap {
    $h = Get-LocalHome
    $canonical = if ($h -match '\\') { '\' } else { '/' }
    $map = @()
    $seen = [System.Collections.Generic.HashSet[string]]::new([System.StringComparer]::Ordinal)
    foreach ($sep in $script:HomeSeparators) {
        foreach ($case in $script:HomeCasings) {
            $value = & $case.Apply ($h.Replace($canonical, $sep.Sep))
            if (-not $seen.Add($value)) { continue }
            $suffix = @($sep.Id, $case.Id) | Where-Object { $_ }
            $map += @{ Token = '{{HOME' + (($suffix | ForEach-Object { '_' + $_ }) -join '') + '}}'; Value = $value }
        }
    }
    return @($map | Sort-Object { - $_.Value.Length })
}

# Config files are not all UTF-8: the opencodex service launcher and its Task
# Scheduler XML are UTF-16LE, and rewriting them as UTF-8 silently breaks them.
# Read/write keeps whatever encoding the file already had.
function Read-TextFile {
    param([string]$Path)
    $bytes = [System.IO.File]::ReadAllBytes($Path)
    $encoding =
        if     ($bytes.Length -ge 2 -and $bytes[0] -eq 0xFF -and $bytes[1] -eq 0xFE) { [System.Text.UnicodeEncoding]::new($false, $true) }
        elseif ($bytes.Length -ge 2 -and $bytes[0] -eq 0xFE -and $bytes[1] -eq 0xFF) { [System.Text.UnicodeEncoding]::new($true, $true) }
        elseif ($bytes.Length -ge 3 -and $bytes[0] -eq 0xEF -and $bytes[1] -eq 0xBB -and $bytes[2] -eq 0xBF) { [System.Text.UTF8Encoding]::new($true) }
        else { [System.Text.UTF8Encoding]::new($false) }
    return @{ Text = $encoding.GetString($bytes).TrimStart([char]0xFEFF); Encoding = $encoding }
}

function Write-TextFile {
    param([string]$Path, [string]$Text, [object]$Encoding)
    $null = Set-FileBytes -Path $Path -Bytes (Get-TextBytes -Text $Text -Encoding $Encoding)
}

function Get-TextBytes {
    param([string]$Text, [object]$Encoding)
    return ,[byte[]]($Encoding.GetPreamble() + $Encoding.GetBytes($Text))
}

# Every write in these scripts goes through the two functions below, which leave a
# file alone when it already holds the bytes (global rule changeOnlyWhatChanged): a
# rerun then changes nothing, timestamps stay put and a restore reports what it
# really changed. Each returns $true only when it wrote.
function Set-FileBytes {
    param([string]$Path, [byte[]]$Bytes)
    if ((Test-Path -LiteralPath $Path -PathType Leaf) -and [System.Linq.Enumerable]::SequenceEqual([byte[]][System.IO.File]::ReadAllBytes($Path), $Bytes)) { return $false }
    [System.IO.File]::WriteAllBytes($Path, $Bytes)
    return $true
}

function Copy-FileIfChanged {
    param([string]$Source, [string]$Destination)
    return Set-FileBytes -Path $Destination -Bytes ([System.IO.File]::ReadAllBytes($Source))
}

# SetEnvironmentVariable at User scope broadcasts a settings change to every window
# and takes seconds, so it runs only when the stored value differs.
function Set-UserEnv {
    param([string]$Name, [string]$Value)
    if ($IsWindows -and (Test-UserEnvWrite) -and (Get-UserEnvironmentValue $Name) -ne $Value) { Set-UserEnvironmentValue $Name $Value }
    Set-Item -Path ('Env:' + $Name) -Value $Value
}

# Codex prints one row per plugin, "<name>@<marketplace>  installed, enabled  ...";
# the ids installed for the signed-in account are what bootstrap and verify compare
# with manifest.codexPlugins.remote. Returns $null when codex is not on PATH.
function Get-CodexInstalledPlugins {
    if (-not (Get-Command 'codex' -ErrorAction SilentlyContinue)) { return $null }
    $list = & codex plugin list 2>&1 | Out-String
    return ,@([regex]::Matches($list, '(?m)^(\S+@\S+)\s+installed') | ForEach-Object { $_.Groups[1].Value })
}

# Text formats we tokenize inside snapshotted directories. Anything else is
# copied byte-for-byte.
function Test-TextFile {
    param([string]$Path)
    return ([System.IO.Path]::GetExtension($Path) -in @('.json', '.jsonc', '.toml', '.yaml', '.yml', '.md', '.rules', '.cjs', '.js', '.mjs', '.ts', '.xml', '.vbs', '.cmd', '.bat', '.ps1', '.sh', '.txt', '.conf', '.ini', ''))
}

# Replace machine-specific absolute home paths with portable {{HOME*}} tokens.
function ConvertTo-Portable {
    param([string]$Text)
    $sb = [System.Text.StringBuilder]::new($Text)
    foreach ($e in Get-HomeTokenMap) { [void]$sb.Replace($e.Value, $e.Token) }
    return $sb.ToString()
}

# Reverse of ConvertTo-Portable using this machine's home layout.
function ConvertFrom-Portable {
    param([string]$Text)
    $sb = [System.Text.StringBuilder]::new($Text)
    foreach ($e in Get-HomeTokenMap) { [void]$sb.Replace($e.Token, $e.Value) }
    return $sb.ToString()
}

# A cli-proxy-api payload override that sets max_tokens exists to lift the
# Responses->Claude translator default its match names. A value at or below that
# default caps every reply instead: a verification run once left max_tokens 24
# there, and every Codex turn on the routed Claude models, a bare hello included,
# ended incomplete/max_output_tokens. Returns one message per offending cap.
function Get-CpaOutputCapViolations {
    param([string]$Yaml)
    $section = [regex]::Match($Yaml, '(?ms)^payload:[^\n]*\n(.*?)(?=^\S|\z)')
    if (-not $section.Success) { return @() }
    $defaults = @([regex]::Matches($section.Groups[1].Value, '"max_tokens"\s*:\s*(\d+)') | ForEach-Object { [long]$_.Groups[1].Value })
    if ($defaults.Count -eq 0) { return @() }
    $floor = ($defaults | Measure-Object -Maximum).Maximum
    return @([regex]::Matches($section.Groups[1].Value, '(?m)^\s+max_tokens:\s*(\d+)\s*$') |
        ForEach-Object { [long]$_.Groups[1].Value } |
        Where-Object { $_ -le $floor } |
        ForEach-Object { 'payload override max_tokens ' + $_ + ' does not exceed the matched default ' + $floor })
}

# A proxy every client routes through must survive unplugging and run without a time limit.
function Test-ServicePower {
    param($Settings, $Service)
    return ($Settings.DisallowStartIfOnBatteries -eq (-not $Service.runOnBattery) -and $Settings.StopIfGoingOnBatteries -eq (-not $Service.runOnBattery) -and $Settings.ExecutionTimeLimit -eq $Service.executionTimeLimit)
}
# The manifest is hand-formatted, so a list is rewritten in place: only that
# array's lines change, and a list holding the same entries is left as it is.
function Set-ManifestList {
    param([string]$ManifestPath, [string[]]$Path, [string[]]$Values)
    $text = [IO.File]::ReadAllText($ManifestPath)
    $at = 0
    if ($Path.Count -gt 1) {
        foreach ($parent in $Path[0..($Path.Count - 2)]) {
            $at = $text.IndexOf('"' + $parent + '": {', $at)
            if ($at -lt 0) { throw ('manifest key not found: ' + $parent) }
        }
    }
    $match = [regex]::new('(?m)^([ \t]*)"' + [regex]::Escape($Path[-1]) + '": \[([^\]]*)\]').Match($text, $at)
    if (-not $match.Success) { throw ('manifest list not found: ' + ($Path -join '.')) }
    $current = @([regex]::Matches($match.Groups[2].Value, '"([^"]*)"') | ForEach-Object { $_.Groups[1].Value })
    $wanted = @($Values | Where-Object { $_ } | Sort-Object -Unique)
    $gone = @($current | Where-Object { $wanted -cnotcontains $_ })
    $new = @($wanted | Where-Object { $current -cnotcontains $_ })
    if ($gone.Count -eq 0 -and $new.Count -eq 0) { return }
    $gone | ForEach-Object { Write-Info ('REMOVED from manifest ' + ($Path -join '.') + ': ' + $_) }
    $new | ForEach-Object { Write-Info ('ADDED to manifest ' + ($Path -join '.') + ': ' + $_) }
    $nl = if ($text.Contains("`r`n")) { "`r`n" } else { "`n" }
    $indent = $match.Groups[1].Value
    $body = if ($wanted.Count) { $nl + (($wanted | ForEach-Object { $indent + '  "' + $_ + '"' }) -join (',' + $nl)) + $nl + $indent } else { '' }
    $text = $text.Substring(0, $match.Index) + $indent + '"' + $Path[-1] + '": [' + $body + ']' + $text.Substring($match.Index + $match.Length)
    [IO.File]::WriteAllText($ManifestPath, $text)
}

function Write-Info { param([string]$m) Write-Host ('  ' + $m) }
function Write-Ok   { param([string]$m) Write-Host ('[ OK ] ' + $m) -ForegroundColor Green }
function Write-Fail { param([string]$m) Write-Host ('[FAIL] ' + $m) -ForegroundColor Red }
function Write-Skip { param([string]$m) Write-Host ('[SKIP] ' + $m) -ForegroundColor DarkGray }
function Write-Step { param([string]$m) Write-Host (''); Write-Host ('=== ' + $m) -ForegroundColor Cyan }
