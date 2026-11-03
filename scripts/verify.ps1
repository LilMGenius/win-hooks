#!/usr/bin/env pwsh
<#
.SYNOPSIS
  Verifies that this repo is a complete, restorable snapshot of the agentic coding env.
.DESCRIPTION
  -Mode Repo   : only checks that every manifest artifact exists in the repo (works anywhere).
  -Mode Live   : additionally compares repo snapshots against the live machine and reports drift.
  Exit code 0 = all required checks pass.
#>
[CmdletBinding()]
param(
    [ValidateSet('Repo', 'Live')]
    [string]$Mode = 'Repo',
    [switch]$CheckTokenization
)

. (Join-Path $PSScriptRoot 'common.ps1')

$manifest = Get-Manifest
$root = Get-RepoRoot
$failures = @()
$checks = 0

function Test-Check {
    param([bool]$Ok, [string]$Label, [switch]$Optional)
    $script:checks++
    if ($Ok) { Write-Ok $Label }
    elseif ($Optional) { Write-Skip ($Label + ' (optional)') }
    else { Write-Fail $Label; $script:failures += $Label }
}

Write-Step 'Repo layout'
foreach ($p in @('AGENTS.md', 'CLAUDE.md', 'README.md', 'manifest.json', 'skills/load/SKILL.md', 'skills/save/SKILL.md', 'scripts/bootstrap.ps1', 'scripts/bootstrap.sh', 'scripts/copy-desktop-launchers.ps1', 'scripts/snapshot.ps1', 'scripts/verify.ps1', 'scripts/common.ps1', 'launchers/cli-proxy-api-start.cmd', 'launchers/cli-proxy-api-start.command')) {
    Test-Check (Test-Path (Join-Path $root $p)) ('exists: ' + $p)
}

# Tokenization gate. The repo must not contain an absolute home path for ANY
# account: that is what pins a "portable" snapshot to one machine. Detect the
# shape (<drive>:<sep>Users<sep><name> or /Users|/home/<name>) rather than a
# specific username, so it also fails for a username this code has never seen.
# The scope is what git would commit (tracked plus untracked-but-not-ignored),
# read from git itself: harness state that tools drop into the checkout and
# ignore (.codexclaw/ via .git/info/exclude, .omo/, .re0/) is never a snapshot.
Write-Step 'Tokenization (no machine-specific home paths)'
$homeShapes = @(
    '[A-Za-z]:(?:\\{1,4}|/{1,2})Users(?:\\{1,4}|/{1,2})[A-Za-z0-9._-]+',
    '/(?:Users|home)/[A-Za-z0-9._-]+'
)
$scanned = 0
$leaks = @()
git -C $root -c core.quotepath=false ls-files -z --cached --others --exclude-standard |
    ForEach-Object { $_ -split [char]0 } |
    Where-Object { $_ -and (Test-Path -LiteralPath (Join-Path $root $_) -PathType Leaf) } |
    ForEach-Object { Get-Item -LiteralPath (Join-Path $root $_) -Force } |
    ForEach-Object {
        $scanned++
        $text = [System.IO.File]::ReadAllText($_.FullName)
        foreach ($shape in $homeShapes) {
            foreach ($m in [regex]::Matches($text, $shape)) {
                # Program Files / shared roots are not per-user paths.
                if ($m.Value -match 'Users(?:\\{1,4}|/{1,2})(Public|Default|All Users)') { continue }
                $leaks += ('{0}: {1}' -f $_.FullName.Substring($root.Length + 1), $m.Value)
            }
        }
    }
Test-Check ($leaks.Count -eq 0) ('no absolute home path in any of ' + $scanned + ' files')
if ($leaks.Count -gt 0) { $leaks | Select-Object -Unique | ForEach-Object { Write-Info $_ } }
if ($CheckTokenization) {
    Write-Step 'Result (tokenization only)'
    if ($failures.Count -eq 0) { Write-Host ('PASS - ' + $checks + ' checks') -ForegroundColor Green; exit 0 }
    Write-Host ('FAIL - ' + $failures.Count + ' of ' + $checks + ' checks failed:') -ForegroundColor Red
    $failures | ForEach-Object { Write-Host ('  - ' + $_) -ForegroundColor Red }
    exit 1
}

Write-Step 'Source-link regressions'
& node --version
& node --test (Join-Path $root 'scripts/link-skills.test.mjs') (Join-Path $root 'scripts/skill-twins.test.mjs') (Join-Path $root 'scripts/support-table.test.mjs') (Join-Path $root 'scripts/skill-meta.test.mjs')
Test-Check ($LASTEXITCODE -eq 0) 'source-link identity, skill twins and the support registry'
& (Join-Path $PSHOME $(if ($IsWindows) { 'pwsh.exe' } else { 'pwsh' })) -NoProfile -File (Join-Path $PSScriptRoot 'omo-shims.test.ps1')
Test-Check ($LASTEXITCODE -eq 0) 'omo shim repair, cache relinking, and idempotence regressions'
& (Join-Path $PSHOME $(if ($IsWindows) { 'pwsh.exe' } else { 'pwsh' })) -NoProfile -File (Join-Path $PSScriptRoot 'manifest-list.test.ps1')
Test-Check ($LASTEXITCODE -eq 0) 'snapshot rewrites a manifest list to match the machine, removals included, without touching other lines'
& node (Join-Path $PSScriptRoot 'support-table.mjs') | ForEach-Object { Write-Info $_ }
Test-Check ($LASTEXITCODE -eq 0) 'every supported program names a manifest entry and the generated tables match support.json'

Write-Step 'Config snapshots'
foreach ($f in $manifest.files) {
    $repoPath = Join-Path $root $f.repo
    $optional = ($f.PSObject.Properties.Name -contains 'optional') -and $f.optional
    Test-Check (Test-Path $repoPath) ('snapshot: ' + $f.repo) -Optional:$optional
}
foreach ($d in $manifest.dirs) {
    $repoPath = Join-Path $root $d.repo
    $optional = ($d.PSObject.Properties.Name -contains 'optional') -and $d.optional
    Test-Check (Test-Path $repoPath) ('snapshot dir: ' + $d.repo) -Optional:$optional
}

Write-Step 'Snapshot integrity'
$codexToml = Join-Path $root 'configs/codex/config.toml'
if (Test-Path $codexToml) {
    $text = Get-Content $codexToml -Raw -Encoding UTF8
    Test-Check ($text -match '\{\{HOME[_}]') 'codex/config.toml uses portable {{HOME*}} tokens'
    foreach ($id in $manifest.codexPlugins.enabled) {
        Test-Check ($text -like ('*plugins."' + $id + '"*')) ('codex plugin recorded: ' + $id)
    }
    # The mirror above only catches a plugin the snapshot dropped. One enabled on
    # the machine but absent from the manifest is the same drift running the other
    # way, and it stayed invisible until unified-computer-use replaced sites.
    $snapshotPlugins = @([regex]::Matches($text, '(?m)^\[plugins\."([^"]+)"\]') | ForEach-Object { $_.Groups[1].Value } | Select-Object -Unique)
    $undeclared = @($snapshotPlugins | Where-Object { $manifest.codexPlugins.enabled -notcontains $_ })
    Test-Check ($undeclared.Count -eq 0) 'every codex plugin in the snapshot is declared'
    if ($undeclared.Count -gt 0) { $undeclared | ForEach-Object { Write-Info $_ } }
    # Codex re-syncs a Git marketplace at every session start and follows its default
    # branch unless the block carries a ref; a new version replaces the cache under live
    # sessions and changes the content hash every hook approval was recorded against.
    $unpinned = @([regex]::Matches($text, '(?ms)^\[marketplaces\.([^\]]+)\]\r?\n((?:(?!^\[).)*)') |
        Where-Object { $_.Groups[2].Value -match '(?m)^source_type = "git"' -and $_.Groups[2].Value -notmatch '(?m)^ref = ' } |
        ForEach-Object { $_.Groups[1].Value } |
        Where-Object { -not $manifest.codexPlugins.followBranch.PSObject.Properties[$_] })
    Test-Check ($unpinned.Count -eq 0) 'every codex Git marketplace pins a ref or is named in codexPlugins.followBranch with a reason'
    $unpinned | ForEach-Object { Write-Info $_ }
} else { Test-Check $false 'codex/config.toml present for integrity check' }

$lspClient = Join-Path $root 'configs/codex/lsp-client.json'
if (Test-Path $lspClient) {
    # A global language-server setting that names one TypeScript overrides every project's own
    # copy, so the TypeScript entry may only name a fallback, and astro-ls, which accepts a single
    # fixed tsdk, reaches TypeScript through the workspace-first shim in ~/.codex/lsp-runtime/tsdk.
    $lsp = (Get-Content $lspClient -Raw -Encoding UTF8 | ConvertFrom-Json -AsHashtable)['lsp']
    $tsInit = if ($lsp['typescript']) { $lsp['typescript']['initialization'] }
    $tsserver = if ($tsInit) { $tsInit['tsserver'] }
    Test-Check ($tsserver -is [System.Collections.IDictionary] -and -not $tsserver.Contains('path') -and $tsserver.Contains('fallbackPath')) 'typescript LSP resolves the workspace TypeScript before its fallback'
    $astroInit = if ($lsp['astro']) { $lsp['astro']['initialization'] }
    $tsdk = if ($astroInit -and $astroInit['typescript']) { $astroInit['typescript']['tsdk'] }
    Test-Check (-not $lsp.Contains('astro') -or "$tsdk" -match '[\\/]lsp-runtime[\\/]tsdk$') 'astro LSP resolves TypeScript through the workspace-first tsdk shim'
}

$claudeSettings = Join-Path $root 'configs/claude/settings.json'
if (Test-Path $claudeSettings) {
    $cfg = Get-Content $claudeSettings -Raw -Encoding UTF8 | ConvertFrom-Json
    foreach ($id in $manifest.claudePlugins.enabled) {
        $known = $cfg.enabledPlugins.PSObject.Properties.Name -contains $id
        $installed = (Get-Content (Join-Path $root 'configs/claude/plugins/installed_plugins.json') -Raw -Encoding UTF8 | ConvertFrom-Json).plugins.PSObject.Properties.Name -contains $id
        Test-Check ($known -or $installed) ('claude plugin recorded: ' + $id)
    }
    foreach ($m in $manifest.claudePlugins.marketplaces.PSObject.Properties.Name) {
        $mk = Get-Content (Join-Path $root 'configs/claude/plugins/known_marketplaces.json') -Raw -Encoding UTF8 | ConvertFrom-Json
        Test-Check ($mk.PSObject.Properties.Name -contains $m) ('claude marketplace recorded: ' + $m)
    }
} else { Test-Check $false 'claude/settings.json present for integrity check' }

$keyDir = Join-Path $root $manifest.git.keyDir
foreach ($n in @('public-key.asc', 'signing-key.asc', 'ownertrust.txt')) {
    Test-Check (Test-Path (Join-Path $keyDir $n)) ('signing key part: ' + $manifest.git.keyDir + '/' + $n)
}

$cpa = Join-Path $root 'configs/cli-proxy-api/config.yaml'
if (Test-Path $cpa) {
    $y = Get-Content $cpa -Raw -Encoding UTF8
    Test-Check ($y -match 'port:\s*8317') 'cli-proxy-api config keeps port 8317'
    Test-Check ($y -match 'auth-dir:') 'cli-proxy-api config keeps auth-dir'
    $capViolations = @(Get-CpaOutputCapViolations $y)
    Test-Check ($capViolations.Count -eq 0) 'cli-proxy-api payload override raises, never lowers, the output cap'
    $capViolations | ForEach-Object { Write-Info $_ }
} else { Test-Check $false 'cli-proxy-api/config.yaml present' }

$cpaService = $manifest.cliProxyApi.service
$launchers = @($manifest.desktopLaunchers)
$missing = @($launchers | ForEach-Object { $_.windows, $_.posix } | Where-Object { -not (Test-Path (Join-Path $root $_)) })
Test-Check ($missing.Count -eq 0) 'every declared desktop launcher exists'
if ($missing.Count -gt 0) { $missing | ForEach-Object { Write-Info $_ } }
$starter = $launchers | Where-Object { $_.windows -eq 'launchers/cli-proxy-api-start.cmd' -and $_.posix -eq 'launchers/cli-proxy-api-start.command' } | Select-Object -First 1
Test-Check ($null -ne $starter) 'cli-proxy-api desktop launchers are declared'
$windowsStarter = Get-Content (Join-Path $root $starter.windows) -Raw -Encoding UTF8
$posixStarter = Get-Content (Join-Path $root $starter.posix) -Raw -Encoding UTF8
Test-Check ($windowsStarter -match '(?im)^\s*title\s+cli-proxy-api-start\b' -and $windowsStarter -match '(?i)schtasks\s+/Run\s+/TN\s+"\\vg-cli-proxy-api"' -and $posixStarter -match 'CLI_PROXY_API_HOME') 'cli-proxy-api desktop launchers preserve platform startup contract'
$cpaLauncherRepo = Join-Path $root 'configs/cli-proxy-api/cli-proxy-api-service-launcher.vbs'
$winShaped = @($manifest.env.PSObject.Properties | Where-Object { $_.Name -notmatch '_POSIX\z' -and $_.Value -match '\.(cmd|exe|bat)\z' })
$noSibling = @($winShaped | Where-Object { -not $manifest.env.PSObject.Properties[$_.Name + '_POSIX'] })
Test-Check ($noSibling.Count -eq 0) 'every windows-shaped env value has a _POSIX sibling'
if ($noSibling.Count -gt 0) { $noSibling | ForEach-Object { Write-Info $_.Name } }
# The declaration gate above only proves the sibling exists. This one drives the
# resolver the way a POSIX host would and rejects a windows-shaped result.
$badPosix = @(Get-ManifestEnvNames $manifest | Where-Object { (Get-ManifestEnvValue $manifest $_ -Posix:$true) -match '\.(cmd|exe|bat)\z' })
Test-Check ($badPosix.Count -eq 0) 'posix resolution of every manifest env var is platform-clean'
if ($badPosix.Count -gt 0) { $badPosix | ForEach-Object { Write-Info $_ } }
# pathEntries was declared and restored nowhere. A token that survives expansion
# would be written into PATH literally, so the gate is on the expanded form.
$unexpanded = @($manifest.pathEntries | Where-Object { (Expand-Token $_ $manifest) -match '[{}]' })
Test-Check ($unexpanded.Count -eq 0) 'every pathEntries item expands to a concrete path'
if ($unexpanded.Count -gt 0) { $unexpanded | ForEach-Object { Write-Info $_ } }
# The run hint is printed to a human on whichever platform bootstrapped, so the
# posix form must not carry PowerShell's $env: prefix or a backslash separator.
Test-Check ($manifest.cliProxyApi.PSObject.Properties['runPosix'] -and $manifest.cliProxyApi.runPosix -notmatch '\$env:|\\') 'cli-proxy-api run hint has a posix form free of windows syntax'
$homeRelease = [regex]::Match($manifest.env.CLI_PROXY_API_HOME, 'CLIProxyAPI_(.+)_windows_amd64$').Groups[1].Value
Test-Check ($manifest.cliProxyApi.release -eq ('CLIProxyAPI_' + $homeRelease)) 'cli-proxy-api release matches canonical home path'
Test-Check ($cpaService.taskName -eq 'vg-cli-proxy-api' -and $cpaService.taskPath -eq '\') 'cli-proxy-api task identity is portable'
# vibeghost names what it registers with its short form, so Get-ScheduledTask vg-* lists every task it owns.
$taskNames = @([regex]::Matches((Get-Content (Join-Path $root 'manifest.json') -Raw), '"taskName"\s*:\s*"([^"]+)"') | ForEach-Object { $_.Groups[1].Value })
Test-Check ($taskNames.Count -gt 0 -and -not ($taskNames | Where-Object { $_ -notlike 'vg-*' })) ('every manifest taskName starts with vg-: ' + ($taskNames -join ', '))
Test-Check ($cpaService.trigger -eq 'logon') 'cli-proxy-api task uses a logon trigger'
Test-Check ($cpaService.launcher -notmatch 'CLIProxyAPI_|\{CLI_PROXY_API_HOME\}') 'scheduled launcher location is independent of release'
Test-Check (@($manifest.files | Where-Object { $_.repo -eq 'configs/cli-proxy-api/cli-proxy-api-service-launcher.vbs' -and $_.live -eq $cpaService.launcher }).Count -eq 1) 'restore and service share one launcher destination'
Test-Check ($cpaService.hidden -eq $true) 'cli-proxy-api task is hidden'
Test-Check ($cpaService.restartCount -eq 999 -and $cpaService.restartInterval -eq 'PT1M') 'cli-proxy-api task keeps restart 999/PT1M'
Test-Check ($cpaService.runOnBattery -eq $true -and $cpaService.executionTimeLimit -eq 'PT0S') 'cli-proxy-api task runs on battery without a time limit'
if (Test-Path $cpaLauncherRepo) {
    $launcherText = Get-Content $cpaLauncherRepo -Raw -Encoding UTF8
    Test-Check ($launcherText -match 'ExpandEnvironmentStrings\("%CLI_PROXY_API_HOME%"\)') 'cli-proxy-api launcher expands CLI_PROXY_API_HOME'
    Test-Check ($launcherText -match 'cli-proxy-api\.exe' -and $launcherText -match 'config\.yaml' -and $launcherText -match ', 0, True') 'cli-proxy-api launcher runs hidden and waits for exit'
} else { Test-Check $false 'cli-proxy-api service launcher present' }

$trackedRuntime = @(& git -C $root ls-files --cached --others --exclude-standard -- manifest.json scripts configs README.md skills AGENTS.md CLAUDE.md docs support.json launchers)
$retiredCpaVersion = '7.2.' + '144'
$staleCpa = @($trackedRuntime | Where-Object { Select-String -LiteralPath (Join-Path $root $_) -SimpleMatch $retiredCpaVersion -Quiet })
Test-Check ($staleCpa.Count -eq 0) 'no retired cli-proxy-api path in tracked runtime/docs'
if ($staleCpa.Count -gt 0) { $staleCpa | ForEach-Object { Write-Info $_ } }

$ocx = Join-Path $root 'configs/opencodex/config.json'
if (Test-Path $ocx) {
    $o = Get-Content $ocx -Raw -Encoding UTF8 | ConvertFrom-Json
    Test-Check ($o.port -eq $manifest.opencodex.port) 'opencodex port matches manifest'
    Test-Check ($o.defaultProvider -eq $manifest.opencodex.defaultProvider) 'opencodex defaultProvider matches manifest'
    # The provider key has been spelled both cpa and claude-proxy across upstream
    # renames, so the name is read from the manifest instead of being hardcoded here.
    $proxy = $o.providers.PSObject.Properties[$manifest.opencodex.proxyProvider]
    Test-Check ($null -ne $proxy -and $proxy.Value.baseUrl -eq $manifest.opencodex.cpaBaseUrl) ('opencodex ' + $manifest.opencodex.proxyProvider + ' provider points at cli-proxy-api')
} else { Test-Check $false 'opencodex/config.json present' }

if ($Mode -eq 'Live') {
    Write-Step 'Live omo command shims'
    . (Join-Path $PSScriptRoot 'omo-shims.ps1')
    $omoShims = @(Get-OmoShims)
    $omoShimFailures = @()
    foreach ($shim in $omoShims) {
        if ($shim.Targets.Count -eq 0) { $omoShimFailures += ($shim.Name + ' -> <unparseable target>') }
        foreach ($target in $shim.MissingTargets) { $omoShimFailures += ($shim.Name + ' -> ' + $target) }
        if ($shim.BrokenComparisons) { $omoShimFailures += ($shim.Name + ' -> broken quote comparisons') }
    }
    $omoRepair = 'maintain.ps1 -Scope OmoShims -Mode Apply'
    Test-Check ($omoShimFailures.Count -eq 0) "every installer-marked omo command shim has valid syntax and targets; repair: $omoRepair"
    $omoShimFailures | ForEach-Object { Write-Info $_ }
    if ($IsWindows -and $omoShims.Count -gt 0) {
        $representative = $omoShims | Where-Object Name -eq 'ulw-loop.cmd' | Select-Object -First 1
        if (-not $representative) { $representative = $omoShims | Where-Object Name -eq 'omo-agent-toolkit.cmd' | Select-Object -First 1 }
        $omoRuns = $false
        if ($representative) {
            try {
                $result = Invoke-OmoShim -Path $representative.Path
                $omoRuns = -not $result.TimedOut -and $result.ExitCode -eq 0
                if (-not $omoRuns) { Write-Info "$($representative.Name): exit=$($result.ExitCode) timeout=$($result.TimedOut) $($result.Error)" }
            } catch { Write-Info $_.Exception.Message }
        } else { Write-Info 'No marked ulw-loop.cmd or omo-agent-toolkit.cmd representative found' }
        Test-Check $omoRuns "omo shim help exits 0 within 20s with NUL stdin; repair: $omoRepair"
    }
    if ($IsWindows) {
        $taskOk = $true
        try { & (Join-Path $PSScriptRoot 'repair-omo-shim-task.ps1') -Check | ForEach-Object { Write-Info $_ } } catch { $taskOk = $false; Write-Info $_.Exception.Message }
        Test-Check $taskOk 'the hidden omo shim repair task runs the installed runner at logon and hourly at minute 0; repair: scripts/repair-omo-shim-task.ps1'
        $linkOk = $true
        try { & (Join-Path $PSScriptRoot 'repair-skill-links-task.ps1') -Check | ForEach-Object { Write-Info $_ } } catch { $linkOk = $false; Write-Info $_.Exception.Message }
        Test-Check $linkOk 'the hidden skill link task junctions checkout skills into every agent home at logon and hourly at minute 0; repair: scripts/repair-skill-links-task.ps1'
    }

    Write-Step 'Live parity (repo snapshot vs installed machine)'
    $haveCodex = Get-CodexInstalledPlugins
    if ($null -ne $haveCodex) {
        foreach ($id in $manifest.codexPlugins.remote) { Test-Check ($haveCodex -contains $id) ('codex remote plugin installed for this account: ' + $id) }
        $undeclaredRemote = @($haveCodex | Where-Object { $_ -like '*@openai-curated-remote' -and $manifest.codexPlugins.remote -notcontains $_ })
        Test-Check ($undeclaredRemote.Count -eq 0) 'every installed codex remote plugin is declared in codexPlugins.remote'
        $undeclaredRemote | ForEach-Object { Write-Info $_ }
    }
    foreach ($f in $manifest.files) {
        $repoPath = Join-Path $root $f.repo
        $livePath = Expand-Token $f.live $manifest
        $optional = ($f.PSObject.Properties.Name -contains 'optional') -and $f.optional
        $winOnly = ($f.PSObject.Properties.Name -contains 'windowsOnly') -and $f.windowsOnly
        if ($winOnly -and -not $IsWindows) { Write-Skip ($f.repo + ' (windows only)'); continue }
        if (-not (Test-Path $livePath)) { Test-Check $false ('live missing: ' + $f.live) -Optional:$optional; continue }
        if (-not (Test-Path $repoPath)) { Test-Check $false ('repo missing: ' + $f.repo) -Optional:$optional; continue }
        $liveText = Get-Content $livePath -Raw -Encoding UTF8
        $repoText = ConvertFrom-Portable (Get-Content $repoPath -Raw -Encoding UTF8)
        $same = ($liveText.Replace("`r`n", "`n").TrimEnd() -eq $repoText.Replace("`r`n", "`n").TrimEnd())
        Test-Check $same ('in sync: ' + $f.repo)
    }
    Write-Step 'Live Vercel projects (every project connected to git)'
    & node (Join-Path (Get-LocalHome) '.agents/skills/vercel2git/scripts/audit.mjs') | ForEach-Object { Write-Info $_ }
    Test-Check ($LASTEXITCODE -eq 0) 'every Vercel project in a team we can write to is connected to a git repository (vercel2git skill); repair: vercel git connect, or delete the project'

    Write-Step 'Live Aside updater (no orphaned installer)'
    & pwsh -NoProfile -File (Join-Path (Get-LocalHome) '.agents/skills/aside-updater-reap/scripts/reap.ps1') | ForEach-Object { Write-Info $_ }
    Test-Check ($LASTEXITCODE -eq 0) 'no Aside UpdaterSetup.exe outlives its launcher (an orphan holds a Windows Installer transaction and every .msi returns 1603); repair: the aside-updater-reap skill, reap.ps1 -Apply, elevated'

    Write-Step 'Live skill twins (one entry per skill)'
    & node (Join-Path $PSScriptRoot 'skill-twins.mjs') | ForEach-Object { Write-Info $_ }
    Test-Check ($LASTEXITCODE -eq 0) 'no global skill folder shares a name with a skill an installed plugin ships; repair: delete the global copy'

    $wslConfig = Join-Path (Get-LocalHome) '.wslconfig'
    if ($IsWindows -and (Test-Path -LiteralPath $wslConfig) -and (Select-String -LiteralPath $wslConfig -Pattern '^\s*networkingMode\s*=\s*mirrored' -Quiet)) {
        Write-Step 'Live WSL network (mirrored mode came up)'
        # A failed mirrored start falls back to networkingMode=None silently: the guest keeps only loopback.
        $default = (& wsl.exe --list --quiet 2>$null | ForEach-Object { ($_ -replace "`0", '').Trim() } | Where-Object { $_ -and $_ -notmatch '^docker-desktop' } | Select-Object -First 1)
        $route = if ($default) { & wsl.exe -d $default --exec /bin/sh -c 'ip route show default' 2>$null } else { '' }
        Write-Info "distribution=$default route=$route"
        Test-Check ([bool]$route) 'the WSL guest has a default route under mirrored networking; when it has only loopback, read docs/CONTRACT.md#windows-hosted-provider-from-wsl for the 4095-port reservation'
    }

    Write-Step 'Live tooling'
    foreach ($t in @('codex', 'claude', 'ocx', 'node', 'git')) {
        Test-Check ([bool](Get-Command $t -ErrorAction SilentlyContinue)) ('on PATH: ' + $t)
    }
    $nodeRuns = $false
    if (Get-Command node -ErrorAction SilentlyContinue) {
        $nodeVersion = & node --version 2>$null
        $nodeRuns = $LASTEXITCODE -eq 0 -and "$nodeVersion" -match '^v\d+\.\d+\.\d+$'
    }
    Test-Check $nodeRuns 'Node executes from the verification runtime (local MCP prerequisite)'

    Write-Step 'Live npm globals'
    $installed = @{}
    if (Get-Command npm -ErrorAction SilentlyContinue) {
        $deps = (npm ls -g --depth=0 --json 2>$null | ConvertFrom-Json).dependencies
        if ($deps) { $deps.PSObject.Properties | ForEach-Object { $installed[$_.Name] = $_.Value.version } }
    }
    foreach ($pkg in $manifest.npmGlobals) {
        $name = $pkg.Substring(0, $pkg.LastIndexOf('@'))
        $want = $pkg.Substring($pkg.LastIndexOf('@') + 1)
        Test-Check ($installed.ContainsKey($name) -and $installed[$name] -eq $want) ('npm -g version: ' + $name + '@' + $want)
    }

    Write-Step 'Live VS Code extensions'
    if (Get-Command code -ErrorAction SilentlyContinue) {
        $haveExtensions = @(& code --list-extensions 2>$null | ForEach-Object { $_.ToLowerInvariant() })
        $missingExtensions = @($manifest.vscodeExtensions | Where-Object { $haveExtensions -notcontains $_ })
        $unlistedExtensions = @($haveExtensions | Where-Object { $manifest.vscodeExtensions -notcontains $_ })
        Test-Check ($missingExtensions.Count -eq 0) ('every listed VS Code extension is installed (' + @($manifest.vscodeExtensions).Count + ')')
        $missingExtensions | ForEach-Object { Write-Info ('missing: ' + $_) }
        Test-Check ($unlistedExtensions.Count -eq 0) 'every installed VS Code extension is listed in vscodeExtensions; repair: snapshot.ps1'
        $unlistedExtensions | ForEach-Object { Write-Info ('unlisted: ' + $_) }
    } else { Write-Skip 'VS Code extensions (VS Code not installed)' }

    Write-Step 'Live language servers (post-edit hook roundtrip)'
    # Every configured language must turn a known error into a blocking diagnostic through the same
    # hook Codex runs after an edit, and a file without an extension must stay silent. A server that
    # is missing, hangs in initialize, ships without its LSP, or reports only a first empty publish
    # still reads as installed in lsp status; only the roundtrip tells them apart.
    $lspHook = Get-ChildItem -LiteralPath (Expand-Token '{HOME}/.codex/plugins/cache/sisyphuslabs/omo' $manifest) -Directory -ErrorAction SilentlyContinue |
        Sort-Object LastWriteTime -Descending |
        ForEach-Object { Join-Path $_.FullName 'components/lsp/dist/cli.js' } |
        Where-Object { Test-Path $_ } |
        Select-Object -First 1
    if (-not $lspHook) {
        Test-Check $false 'omo post-edit LSP hook is installed'
    } else {
        $probes = @(
            @{ File = 'probe.ts'; Source = 'typescript'; Text = "const n: number = 'x';`nexport { n };`n" }
            @{ File = 'probe.py'; Source = 'basedpyright'; Text = "x: int = 'x'`n" }
            @{ File = 'main.go'; Source = 'compiler'; Text = "package main`n`nfunc main() {`n`tvar n int = `"three`"`n`t_ = n`n}`n" }
            @{ File = 'Dockerfile'; Source = 'dockerfile-utils'; Text = "FROMM ubuntu:24.04`n" }
            @{ File = 'probe.astro'; Source = 'ts'; Text = "---`nconst count: number = 'three';`n---`n<p>{count}</p>`n" }
            @{ File = 'probe.toml'; Source = 'Even Better TOML'; Text = "name = `n" }
            @{ File = 'probe.ps1'; Source = 'PowerShell'; Text = "function Test-Probe {`n    Write-Output 'x'`n" }
            @{ File = 'probe.sh'; Source = 'shellcheck'; Text = "if [ 1 ]; then`n  echo x`n" }
            @{ File = 'probe.yaml'; Source = 'YAML'; Text = "a: [1, 2`n" }
            @{ File = 'probe.json'; Source = 'biome'; Text = "{ `"a`": 1,, }`n" }
            @{ File = '.gitignore'; Source = $null; Text = "node_modules/`n" }
        )
        # One fixed workspace: the daemon keeps each server running in its root for minutes, so a
        # fresh directory per run stays locked past the run and piles up, while this one is reused warm.
        $probeDir = Join-Path ([IO.Path]::GetTempPath()) 'vibeghost-lsp-probe'
        $probeSession = 'vibeghost-lsp-probe-' + [guid]::NewGuid().ToString('N')
        New-Item -ItemType Directory -Force -Path $probeDir | Out-Null
        [IO.File]::WriteAllText((Join-Path $probeDir 'go.mod'), "module probe`n`ngo 1.22`n")
        foreach ($p in $probes) { [IO.File]::WriteAllText((Join-Path $probeDir $p.File), $p.Text) }
        $blocks = @{}
        $runHook = {
            param([object[]]$Batch)
            $patch = "*** Begin Patch`n" + (($Batch | ForEach-Object { '*** Update File: ' + (Join-Path $probeDir $_.File) + "`n@@`n+probe`n" }) -join '') + "*** End Patch`n"
            $payload = @{ session_id = $probeSession; hook_event_name = 'PostToolUse'; tool_name = 'apply_patch'; tool_input = @{ command = $patch }; tool_response = 'Success.' } | ConvertTo-Json -Depth 4 -Compress
            Push-Location -LiteralPath $probeDir
            try { $raw = ($payload | & node $lspHook hook post-tool-use) -join "`n" } finally { Pop-Location }
            if ([string]::IsNullOrWhiteSpace($raw)) { return }
            $reason = ($raw | ConvertFrom-Json).reason
            foreach ($m in [regex]::Matches($reason, '(?s)LSP diagnostics after editing (?<path>[^\r\n]+?):\r?\n\r?\n(?<body>.*?)(?=\r?\n\r?\nLSP diagnostics after editing |\z)')) {
                $blocks[[IO.Path]::GetFileName($m.Groups['path'].Value)] = $m.Groups['body'].Value
            }
        }
        $reports = { param($p) $blocks[$p.File] -match ('error\[' + [regex]::Escape($p.Source) + '\]') }
        & $runHook $probes
        # A server still indexing its workspace can miss the freshness window once, so only a probe
        # that fails a second call counts.
        $retry = @($probes | Where-Object { $_.Source -and -not (& $reports $_) })
        if ($retry.Count -gt 0) { & $runHook $retry }
        foreach ($p in $probes) {
            if ($p.Source) {
                $ok = & $reports $p
                Test-Check $ok ('lsp: ' + $p.File + ' reports its error through ' + $p.Source)
                if (-not $ok) { Write-Info ($blocks[$p.File] ?? 'no diagnostics returned') }
            } else {
                Test-Check (-not $blocks.ContainsKey($p.File)) ('lsp: ' + $p.File + ' without an extension stays silent')
                if ($blocks.ContainsKey($p.File)) { Write-Info $blocks[$p.File] }
            }
        }
        Remove-Item -LiteralPath (Join-Path $HOME ('.codex/codex-lsp/sessions/' + $probeSession + '.json')) -Force -ErrorAction SilentlyContinue
    }

    Write-Step 'Live cli-proxy-api service'
    $expectedCpaHome = Get-CliProxyHome $manifest
    # The live file is checked on its own: cli-proxy-api hot-reloads it, so a bad
    # cap takes effect before any snapshot or parity check sees it.
    $liveCpaConfig = Join-Path $expectedCpaHome 'config.yaml'
    if (Test-Path $liveCpaConfig) {
        $liveCapViolations = @(Get-CpaOutputCapViolations (Get-Content $liveCpaConfig -Raw -Encoding UTF8))
        Test-Check ($liveCapViolations.Count -eq 0) 'live cli-proxy-api payload override raises, never lowers, the output cap'
        $liveCapViolations | ForEach-Object { Write-Info $_ }
    } else { Test-Check $false ('live cli-proxy-api config present: ' + $liveCpaConfig) }
    if ($IsWindows) {
    $userCpaHome = [Environment]::GetEnvironmentVariable('CLI_PROXY_API_HOME', 'User')
    $userPath = [Environment]::GetEnvironmentVariable('Path', 'User')
    Test-Check ($userCpaHome -eq $expectedCpaHome) 'user CLI_PROXY_API_HOME matches manifest'
    Test-Check (@($userPath -split ';' | Where-Object { $_.TrimEnd('\', '/') -eq $expectedCpaHome }).Count -gt 0) 'user PATH contains canonical CLI_PROXY_API_HOME'
    Test-Check (Test-Path (Join-Path $expectedCpaHome 'cli-proxy-api.exe')) 'cli-proxy-api executable exists at manifest home'
    try {
        $task = Get-ScheduledTask -TaskName $cpaService.taskName -TaskPath $cpaService.taskPath -ErrorAction Stop
        $expectedLauncher = Expand-Token $cpaService.launcher $manifest
        $action = @($task.Actions)[0]
        Test-Check ($action.Execute -match '(?i)[\\/]wscript\.exe$') 'cli-proxy-api task executes wscript.exe'
        Test-Check ($action.Arguments -eq ('/b /nologo "' + $expectedLauncher + '"')) 'cli-proxy-api task points at manifest launcher'
        Test-Check (@($task.Triggers | Where-Object { $_.CimClass.CimClassName -eq 'MSFT_TaskLogonTrigger' }).Count -gt 0) 'cli-proxy-api task has logon trigger'
        Test-Check ($task.Settings.Hidden -eq $cpaService.hidden) 'cli-proxy-api live task is hidden'
        Test-Check ($task.Settings.RestartCount -eq $cpaService.restartCount -and $task.Settings.RestartInterval -eq $cpaService.restartInterval) 'cli-proxy-api live task keeps restart contract'
        Test-Check (Test-ServicePower $task.Settings $cpaService) 'cli-proxy-api live task keeps power contract'
    } catch { Test-Check $false ('cli-proxy-api scheduled task exists: ' + $cpaService.taskPath + $cpaService.taskName) }
    # A task that starts a console program opens its console in the default terminal, and Windows
    # Terminal shows it as an empty window whatever -WindowStyle says. Measured 2026-10-04: four
    # user tasks put windows on screen at logon and on their schedules; conhost.exe --headless or
    # wscript.exe start the same command with no window.
    $consoleTasks = @(Get-ScheduledTask -TaskPath '\' -ErrorAction SilentlyContinue | Where-Object {
        $_.State -ne 'Disabled' -and $_.Principal.LogonType -eq 'Interactive'
    } | Where-Object {
        @($_.Actions | Where-Object { $_.Execute -match '(?i)(^|[\\/])(powershell|pwsh|cmd)(\.exe)?"?$|\.(cmd|bat|ps1)"?$' }).Count -gt 0
    } | ForEach-Object { $_.TaskName })
    Test-Check ($consoleTasks.Count -eq 0) 'no user scheduled task opens a console window'
    $consoleTasks | ForEach-Object { Write-Info ('starts a console directly; run it under conhost.exe --headless: ' + $_) }
    } else {
        $runtimeHome = $env:CLI_PROXY_API_HOME
        $runtimePath = $env:PATH
        Test-Check ($runtimeHome -eq $expectedCpaHome) 'CLI_PROXY_API_HOME matches manifest'
        Test-Check (@($runtimePath -split ':' | Where-Object { $_.TrimEnd('/', '\') -eq $expectedCpaHome }).Count -gt 0) 'PATH contains canonical CLI_PROXY_API_HOME'
        Test-Check (Test-Path (Join-Path $expectedCpaHome 'cli-proxy-api')) 'cli-proxy-api executable exists at manifest home'
    }
    foreach ($health in @(
        @{ Name = 'cli-proxy-api'; Uri = 'http://' + $manifest.cliProxyApi.listen + '/v1/models'; Codes = @(200, 401) },
        @{ Name = 'opencodex'; Uri = 'http://127.0.0.1:' + $manifest.opencodex.port + '/v1/models'; Codes = @(200, 401) }
    )) {
        try {
            $response = Invoke-WebRequest -Uri $health.Uri -Method Get -TimeoutSec 5 -SkipHttpErrorCheck
            Test-Check ($health.Codes -contains [int]$response.StatusCode) ($health.Name + ' health endpoint responds')
        } catch { Test-Check $false ($health.Name + ' health endpoint responds') }
    }
}

Write-Step 'Result'
if ($failures.Count -eq 0) {
    Write-Host ('PASS - ' + $checks + ' checks') -ForegroundColor Green
    exit 0
}
Write-Host ('FAIL - ' + $failures.Count + ' of ' + $checks + ' checks failed:') -ForegroundColor Red
$failures | ForEach-Object { Write-Host ('  - ' + $_) -ForegroundColor Red }
exit 1
