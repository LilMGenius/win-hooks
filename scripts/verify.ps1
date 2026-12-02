#!/usr/bin/env pwsh
<#
.SYNOPSIS
  Verifies the show-me-the-env product and, when a profile is named, that profile.
.DESCRIPTION
  -Mode Repo   : checks what this repository owns (layout, product manifest, package boundary,
                 regressions). With -DataRoot or AGENV_DATA_ROOT it also checks that profile's
                 snapshot integrity. Works anywhere.
  -Mode Live   : additionally compares the named profile against the live machine; it needs a
                 data root and stops without one.
  Exit code 0 = all required checks pass.
#>
[CmdletBinding()]
param(
    [ValidateSet('Repo', 'Live')]
    [string]$Mode = 'Repo',
    [switch]$CheckTokenization,
    [string]$DataRoot
)

. (Join-Path $PSScriptRoot 'common.ps1')
if ($DataRoot) { Set-DataRoot $DataRoot }

$product = Get-ProductManifest
$app = Get-ApplicationRoot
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
foreach ($p in @('AGENTS.md', 'CLAUDE.md', 'README.md', 'manifest.json', 'support.json', 'package.json', 'package-lock.json', 'packaging/allowlist.json', 'schemas/action.schema.json', 'schemas/result.schema.json', 'schemas/profile.schema.json', 'schemas/private-save.schema.json', 'src/schema.mjs', 'src/runtime.mjs', 'src/adapters.mjs', 'src/inventory.mjs', 'src/collect.mjs', 'src/diagnostics.mjs', 'adapters/catalog.json', 'adapters/support.json', 'skills/load/SKILL.md', 'skills/save/SKILL.md', 'scripts/bootstrap.ps1', 'scripts/bootstrap.sh', 'scripts/copy-desktop-launchers.ps1', 'scripts/snapshot.ps1', 'scripts/verify.ps1', 'scripts/common.ps1', 'scripts/package-check.mjs', 'launchers/cli-proxy-api-start.cmd', 'launchers/cli-proxy-api-start.command')) {
    Test-Check (Test-Path (Join-Path $app $p)) ('exists: ' + $p)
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
git -C $app -c core.quotepath=false ls-files -z --cached --others --exclude-standard |
    ForEach-Object { $_ -split [char]0 } |
    Where-Object { $_ -and (Test-Path -LiteralPath (Join-Path $app $_) -PathType Leaf) } |
    ForEach-Object { Get-Item -LiteralPath (Join-Path $app $_) -Force } |
    ForEach-Object {
        $scanned++
        $text = [System.IO.File]::ReadAllText($_.FullName)
        foreach ($shape in $homeShapes) {
            foreach ($m in [regex]::Matches($text, $shape)) {
                # Program Files / shared roots are not per-user paths.
                if ($m.Value -match 'Users(?:\\{1,4}|/{1,2})(Public|Default|All Users)') { continue }
                $leaks += ('{0}: {1}' -f $_.FullName.Substring($app.Length + 1), $m.Value)
            }
        }
    }
Test-Check ($leaks.Count -eq 0) ('no absolute home path in any of ' + $scanned + ' files')
if ($leaks.Count -gt 0) { $leaks | Select-Object -Unique | ForEach-Object { Write-Info $_ } }
# The product is for strangers' machines: no private-network address or local evidence path beyond the baseline, and no value from the owner's own needle file (AGENV_DEID_NEEDLES, set on the owner's machine only).
Write-Step 'Openness (no one person or household in a tracked file)'
$opennessOut = & node (Join-Path $PSScriptRoot 'openness-check.mjs')
$opennessExit = $LASTEXITCODE
Test-Check ($opennessExit -eq 0) 'openness check (shapes against the baseline, then needles when given)'
if ($opennessExit -ne 0) { $opennessOut | ForEach-Object { Write-Info $_ } }
if ($CheckTokenization) {
    Write-Step 'Result (tokenization only)'
    if ($failures.Count -eq 0) { Write-Host ('PASS - ' + $checks + ' checks') -ForegroundColor Green; exit 0 }
    Write-Host ('FAIL - ' + $failures.Count + ' of ' + $checks + ' checks failed:') -ForegroundColor Red
    $failures | ForEach-Object { Write-Host ('  - ' + $_) -ForegroundColor Red }
    exit 1
}

# A person's profile lives in their own data root, never here, so the product
# repository tracks no configs/ or secrets/ path at any depth and no profile key.
Write-Step 'Application and profile boundary'
$tracked = @(git -C $app -c core.quotepath=false ls-files)
$profilePaths = @($tracked | Where-Object { $_ -match '(^|/)(configs|secrets)/' })
Test-Check ($profilePaths.Count -eq 0) 'no configs/ or secrets/ path is tracked'
$profilePaths | ForEach-Object { Write-Info $_ }
$profileKeys = @('npmGlobals', 'env', 'pathEntries', 'git', 'files', 'dirs', 'claudePlugins', 'codexPlugins', 'skillPackages', 'skillLinks', 'vscodeExtensions', 'packageLists', 'cliProxyApi', 'opencodex') | Where-Object { $product.PSObject.Properties[$_] }
Test-Check (@($profileKeys).Count -eq 0) ('the product manifest holds no profile key: ' + ($profileKeys -join ', '))
& node --version
& node (Join-Path $PSScriptRoot 'package-check.mjs') | ForEach-Object { Write-Info $_ }
Test-Check ($LASTEXITCODE -eq 0) 'the package payload equals packaging/allowlist.json and carries no private data'

# A name the product retired fails wherever a tracked file still types it: docs/NAMES.md lists each one, and
# tools/names/check.mjs runs LilMSkills:renamechk over every tracked file against it.
Write-Step 'Retired names'
$namesOut = & node (Join-Path $app 'tools/names/check.mjs') 2>&1
$namesExit = $LASTEXITCODE
Test-Check ($namesExit -eq 0) 'no tracked file uses a name docs/NAMES.md retired'
if ($namesExit -ne 0) { $namesOut | ForEach-Object { Write-Info "$_" } }

Write-Step 'Product manifest'
# Everything the product registers is named with its prefix, so one query lists all of it.
$tasks = @($product.tasks.PSObject.Properties.Value)
$badNames = @($tasks | Where-Object { $_.taskName -notlike ($product.taskPrefix + '*') -or $_.taskPath -ne '\' } | ForEach-Object { $_.taskName })
Test-Check ($product.taskPrefix -eq 'agenv-' -and $tasks.Count -gt 0 -and $badNames.Count -eq 0) ('every product task is \' + $product.taskPrefix + '*: ' + (($tasks | ForEach-Object taskName) -join ', '))
$cpaService = $product.tasks.cliProxyApi
Test-Check ($cpaService.trigger -eq 'logon') 'cli-proxy-api task uses a logon trigger'
Test-Check ($cpaService.launcher -notmatch 'CLIProxyAPI_|\{CLI_PROXY_API_HOME\}') 'scheduled launcher location is independent of release'
Test-Check ($cpaService.hidden -eq $true) 'cli-proxy-api task is hidden'
Test-Check ($cpaService.restartCount -eq 999 -and $cpaService.restartInterval -eq 'PT1M') 'cli-proxy-api task keeps restart 999/PT1M'
Test-Check ($cpaService.runOnBattery -eq $true -and $cpaService.executionTimeLimit -eq 'PT0S') 'cli-proxy-api task runs on battery without a time limit'
$launchers = @($product.desktopLaunchers)
$missing = @($launchers | ForEach-Object { $_.windows, $_.posix } | Where-Object { -not (Test-Path (Join-Path $app $_)) })
Test-Check ($missing.Count -eq 0) 'every declared desktop launcher exists'
if ($missing.Count -gt 0) { $missing | ForEach-Object { Write-Info $_ } }
$starter = $launchers | Where-Object { $_.windows -eq 'launchers/cli-proxy-api-start.cmd' -and $_.posix -eq 'launchers/cli-proxy-api-start.command' } | Select-Object -First 1
Test-Check ($null -ne $starter) 'cli-proxy-api desktop launchers are declared'
$windowsStarter = Get-Content (Join-Path $app 'launchers/cli-proxy-api-start.cmd') -Raw -Encoding UTF8
$posixStarter = Get-Content (Join-Path $app 'launchers/cli-proxy-api-start.command') -Raw -Encoding UTF8
Test-Check ($windowsStarter -match '(?im)^\s*title\s+cli-proxy-api-start\b' -and $windowsStarter -match ('(?i)schtasks\s+/Run\s+/TN\s+"\\' + [regex]::Escape($cpaService.taskName) + '"') -and $posixStarter -match 'CLI_PROXY_API_HOME') 'cli-proxy-api desktop launchers start the product task and keep the platform startup contract'
$layoutRoots = @(@($product.profileLayout.files) + @($product.profileLayout.dirs) | Where-Object { $_.repo -notmatch '^(configs|secrets)/' -or $_.repo -match '\.\.' })
Test-Check ($layoutRoots.Count -eq 0) 'every profile layout entry stays under configs/ or secrets/ of the data root'

Write-Step 'Regressions'
& node --test (Join-Path $app 'scripts/link-skills.test.mjs') (Join-Path $app 'scripts/skill-twins.test.mjs') (Join-Path $app 'scripts/support-table.test.mjs') (Join-Path $app 'scripts/skill-meta.test.mjs') (Join-Path $app 'scripts/package-check.test.mjs') @(Get-ChildItem -LiteralPath (Join-Path $app 'test') -Filter '*.test.mjs' | Where-Object Name -ne 'qa.test.mjs' | Sort-Object Name | ForEach-Object FullName)
Test-Check ($LASTEXITCODE -eq 0) 'source-link identity, skill twins, the support registry, the package boundary and every engine suite under test/ (needs npm ci)'
& (Join-Path $PSHOME $(if ($IsWindows) { 'pwsh.exe' } else { 'pwsh' })) -NoProfile -File (Join-Path $PSScriptRoot 'omo-shims.test.ps1')
Test-Check ($LASTEXITCODE -eq 0) 'omo shim repair, cache relinking, and idempotence regressions'
& (Join-Path $PSHOME $(if ($IsWindows) { 'pwsh.exe' } else { 'pwsh' })) -NoProfile -File (Join-Path $PSScriptRoot 'manifest-list.test.ps1')
Test-Check ($LASTEXITCODE -eq 0) 'snapshot rewrites a manifest list to match the machine, removals included, without touching other lines'
& (Join-Path $PSHOME $(if ($IsWindows) { 'pwsh.exe' } else { 'pwsh' })) -NoProfile -File (Join-Path $PSScriptRoot 'restart-guard.test.ps1')
Test-Check ($LASTEXITCODE -eq 0) 'the Windows Update restart guard fails every planted unguarded state and passes the guarded one'
& (Join-Path $PSHOME $(if ($IsWindows) { 'pwsh.exe' } else { 'pwsh' })) -NoProfile -File (Join-Path $PSScriptRoot 'browser-priority.test.ps1')
Test-Check ($LASTEXITCODE -eq 0) 'the automation browser priority fails every planted unset or raised state and passes the set one'
& node (Join-Path $PSScriptRoot 'support-table.mjs') | ForEach-Object { Write-Info $_ }
Test-Check ($LASTEXITCODE -eq 0) 'every supported program names a profile layout entry and the generated tables match support.json'

$trackedRuntime = @(& git -C $app ls-files --cached --others --exclude-standard -- manifest.json scripts README.md skills AGENTS.md CLAUDE.md docs support.json launchers)
$retiredCpaVersion = '7.2.' + '144'
$staleCpa = @($trackedRuntime | Where-Object { Select-String -LiteralPath (Join-Path $app $_) -SimpleMatch $retiredCpaVersion -Quiet })
Test-Check ($staleCpa.Count -eq 0) 'no retired cli-proxy-api path in tracked runtime/docs'
if ($staleCpa.Count -gt 0) { $staleCpa | ForEach-Object { Write-Info $_ } }

if (-not (Test-DataRoot)) {
    if ($Mode -eq 'Live') { Write-Fail ('Live mode compares a profile with this machine; pass -DataRoot or set ' + $product.dataRootVariable); exit 1 }
    Write-Step 'Profile'
    Write-Skip ('no profile named (-DataRoot or ' + $product.dataRootVariable + '); product checks only')
} else {
$manifest = Get-ProfileManifest
$root = Get-DataRoot
Write-Step ('Profile snapshots in ' + $root)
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
    # branch unless the block carries a ref. Following latest upstream is the profile's
    # choice, so each follower is declared with its reason: a new version replaces the
    # cache under live sessions and its hooks need approving again at the next start.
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

# signingKeys carries public keys, owner trust and the secret key files (src/signing.mjs); an older
# profile carries one armored secret key export.
if ($manifest.PSObject.Properties['signingKeys']) {
    $keyDir = Join-Path $root $manifest.signingKeys.repo
    foreach ($n in @('public-keys.asc', 'ownertrust.txt')) { Test-Check (Test-Path (Join-Path $keyDir $n)) ('signing key part: ' + $manifest.signingKeys.repo + '/' + $n) }
    Test-Check (@(Get-ChildItem -LiteralPath (Join-Path $keyDir 'private-keys-v1.d') -Filter '*.key' -File -ErrorAction SilentlyContinue).Count -gt 0) ('signing key part: ' + $manifest.signingKeys.repo + '/private-keys-v1.d')
} else {
    $keyDir = Join-Path $root $manifest.git.keyDir
    foreach ($n in @('public-key.asc', 'signing-key.asc', 'ownertrust.txt')) {
        Test-Check (Test-Path (Join-Path $keyDir $n)) ('signing key part: ' + $manifest.git.keyDir + '/' + $n)
    }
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
$cpaPin = @($manifest.tools | Where-Object id -eq 'cli-proxy-api')[0].version
Test-Check ($cpaPin -and $cpaPin -eq $homeRelease) 'cli-proxy-api pin matches the release folder CLI_PROXY_API_HOME names'
# The product task runs the launcher this package ships, copied to the product's own location.
$cpaLauncherRepo = Join-Path $app $cpaService.launcherSource
if (Test-Path $cpaLauncherRepo) {
    $launcherText = Get-Content $cpaLauncherRepo -Raw -Encoding UTF8
    Test-Check ($launcherText -match 'ExpandEnvironmentStrings\("%CLI_PROXY_API_HOME%"\)') 'cli-proxy-api launcher expands CLI_PROXY_API_HOME'
    Test-Check ($launcherText -match 'cli-proxy-api\.exe' -and $launcherText -match 'config\.yaml' -and $launcherText -match ', 0, True') 'cli-proxy-api launcher runs hidden and waits for exit'
} else { Test-Check $false ('cli-proxy-api service launcher present: ' + $cpaService.launcherSource) }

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

}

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
        $runnerOk = $true
        try { & (Join-Path $PSScriptRoot 'repair-runner-skills-task.ps1') -Check | ForEach-Object { Write-Info $_ } } catch { $runnerOk = $false; Write-Info $_.Exception.Message }
        Test-Check $runnerOk 'the hidden runner skill task links the same sources on every runner the profile names, hourly at minute 5; repair: scripts/repair-runner-skills-task.ps1'
        $quotaOk = $true
        try { & (Join-Path $PSScriptRoot 'repair-quota-guard-task.ps1') -Check | ForEach-Object { Write-Info $_ } } catch { $quotaOk = $false; Write-Info $_.Exception.Message }
        Test-Check $quotaOk 'the hidden quota guard task reads the proxy accounts every 15 minutes on the quarter hours; repair: scripts/repair-quota-guard-task.ps1'
    }
    $skillSources = @($manifest.skillLinks.sources | ForEach-Object { Expand-Token $_ $manifest })
    if ($skillSources.Count -gt 0) {
        & node (Join-Path $PSScriptRoot 'verify-skill-sources.mjs') @skillSources 2>&1 | ForEach-Object { Write-Info "$_" }
        Test-Check ($LASTEXITCODE -eq 0) 'skill sources contain every skill in their fetched default branch'
    }

    Write-Step 'Live parity (repo snapshot vs installed machine)'
    $haveCodex = Get-CodexInstalledPlugins
    if ($null -ne $haveCodex) {
        foreach ($id in $manifest.codexPlugins.remote) { Test-Check ($haveCodex -contains $id) ('codex remote plugin installed for this account: ' + $id) }
        $undeclaredRemote = @($haveCodex | Where-Object { $_ -like '*@openai-curated-remote' -and $manifest.codexPlugins.remote -notcontains $_ })
        Test-Check ($undeclaredRemote.Count -eq 0) 'every installed codex remote plugin is declared in codexPlugins.remote'
        $undeclaredRemote | ForEach-Object { Write-Info $_ }
    }
    $script:loadPlan = $null
    foreach ($f in $manifest.files) {
        $repoPath = Join-Path $root $f.repo
        $livePath = Expand-Token $f.live $manifest
        $optional = ($f.PSObject.Properties.Name -contains 'optional') -and $f.optional
        $winOnly = ($f.PSObject.Properties.Name -contains 'windowsOnly') -and $f.windowsOnly
        if ($winOnly -and -not $IsWindows) { Write-Skip ($f.repo + ' (windows only)'); continue }
        # A partial entry (omit or only) differs from its live file by design; agenv load compares
        # it field by field, so it is in sync exactly when a load plans no write for it.
        if (@('omit', 'only') | Where-Object { $f.PSObject.Properties.Name -contains $_ }) {
            if ($null -eq $script:loadPlan) {
                $planJson = & node (Join-Path $app 'bin/agenv.mjs') load --data-root $root --json 2>$null
                $script:loadPlan = try { @(($planJson | Out-String | ConvertFrom-Json).plan.actions | ForEach-Object target) } catch { @('<agenv load did not answer>') }
            }
            Test-Check ($script:loadPlan -notcontains $f.repo -and $script:loadPlan -notcontains '<agenv load did not answer>') ('in sync: ' + $f.repo + ' (fields agenv load compares)')
            continue
        }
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
    & pwsh -NoProfile -File (Join-Path (Get-LocalHome) '.agents/skills/machinekit/scripts/reap.ps1') | ForEach-Object { Write-Info $_ }
    Test-Check ($LASTEXITCODE -eq 0) 'no Aside UpdaterSetup.exe outlives its launcher (an orphan holds a Windows Installer transaction and every .msi returns 1603); repair: the machinekit skill updater reap module, scripts/reap.ps1 -Apply, elevated'

    Write-Step 'Live global agent contract (router budget, one record under two names, a file per principle)'
    & node (Join-Path (Get-LocalHome) '.agents/skills/repokit/scripts/global-contract.mjs') | ForEach-Object { Write-Info $_ }
    Test-Check ($LASTEXITCODE -eq 0) 'the global agent contract fits 12,288 bytes, ~/.claude/CLAUDE.md and ~/.codex/AGENTS.md are one file, and every principle the router names has its file (repokit skill); repair: move the lesson into ~/.claude/principles/<name>.md and keep one rule line in the router'

    Write-Step 'Live skill twins (one entry per skill)'
    & node (Join-Path $PSScriptRoot 'skill-twins.mjs') | ForEach-Object { Write-Info $_ }
    Test-Check ($LASTEXITCODE -eq 0) 'no global skill folder or trusted project link shares a name with a skill an installed plugin ships; repair: delete the global copy, or for a checkout developed here uninstall the plugin and list the checkout in skillLinks.sources'

    Write-Step 'Live skill links (none points at a folder that is gone)'
    & node (Join-Path $PSScriptRoot 'broken-skill-links.mjs') | ForEach-Object { Write-Info $_ }
    Test-Check ($LASTEXITCODE -eq 0) 'every link in the skill folders of ~/.agents, ~/.claude and ~/.codex points at a folder that exists; repair: relink it to its checkout or delete the link'

    Write-Step 'Live skill checkouts (every checkout that carries skills reaches an agent)'
    & node (Join-Path $PSScriptRoot 'unlisted-skill-checkouts.mjs') --manifest (Join-Path $root 'manifest.json') --home (Get-LocalHome) | ForEach-Object { Write-Info $_ }
    Test-Check ($LASTEXITCODE -eq 0) 'every checkout beside the skillLinks sources that carries skills and holds its author''s commits is listed, installed from one of its remotes, or named in skillLinks.exclude with a reason; repair: add its skills folder to skillLinks.sources, install it, or exclude it with the reason'

    Write-Step 'Live local marketplaces (no local plugin checkout behind its source release)'
    & node (Join-Path $PSScriptRoot 'local-marketplace-drift.mjs') --home (Get-LocalHome) | ForEach-Object { Write-Info $_ }
    Test-Check ($LASTEXITCODE -eq 0) 'every plugin marketplace that reads a local git checkout is at its source repository''s latest release and a fork among them has an upstream remote; repair: add the upstream remote and pull the checkout to the release'

    if ($IsWindows) {
        Write-Step 'Live Windows Update restart guard (no unattended restart while signed in)'
        . (Join-Path $PSScriptRoot 'restart-guard.ps1')
        $restartState = Get-RestartGuardState
        $restartFindings = @(Get-RestartGuardFindings -State $restartState)
        Test-Check ($restartFindings.Count -eq 0) ('Windows Update cannot restart this machine while a user is signed in; repair: ' + $script:RestartGuardRepair)
        $restartFindings | ForEach-Object { Write-Info $_ }
        $restartPending = @(Get-RestartGuardPending -State $restartState)
        Test-Check ($restartPending.Count -eq 0) ('no reboot is pending; one that is waits for a restart the person times: ' + ($restartPending -join ', ')) -Optional
    }

    if ($IsWindows) {
        Write-Step 'Live automation browser priority (headless shells start below normal)'
        . (Join-Path $PSScriptRoot 'browser-priority.ps1')
        $priorityFindings = @(Get-BrowserPriorityFindings -State (Get-BrowserPriorityState))
        Test-Check ($priorityFindings.Count -eq 0) ('chrome-headless-shell.exe starts at below-normal CPU and low I/O priority; repair: ' + $script:BrowserPriorityRepair)
        $priorityFindings | ForEach-Object { Write-Info $_ }
    }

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
    if ($IsWindows) {
        # A folder in the temp directory on the user PATH is a test or sandbox run that wrote the
        # real registry; it outlives the folder and can shadow a real install (measured 2026-11-09:
        # nine such entries, one putting an old claude.exe ahead of the upgraded one). The temp
        # folder is the profile's and the registry's, which an overridden TEMP or USERPROFILE cannot move.
        $profileDir = [Environment]::GetFolderPath('UserProfile')
        $envKey = [Microsoft.Win32.Registry]::CurrentUser.OpenSubKey('Environment')
        $raw = { param($n) [string]$envKey.GetValue($n, '', [Microsoft.Win32.RegistryValueOptions]::DoNotExpandEnvironmentNames) -ireplace '%USERPROFILE%', $profileDir }
        $tempRoots = @(Get-UserTempRoots)
        $tempEntries = @((& $raw 'Path') -split ';' | Where-Object { $_.Trim() } | Where-Object {
            $entry = [IO.Path]::GetFullPath([Environment]::ExpandEnvironmentVariables($_.Trim())).TrimEnd('\') + '\'
            @($tempRoots | Where-Object { $entry.StartsWith($_, [StringComparison]::OrdinalIgnoreCase) }).Count -gt 0
        })
        $envKey.Close()
        Test-Check ($tempEntries.Count -eq 0) ('user PATH holds no temp folder (' + ($tempRoots -join ', ') + '); repair: remove each entry named below from HKCU\Environment Path')
        $tempEntries | ForEach-Object { Write-Info $_ }
    }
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
    # A second install of one tool drifts unseen: the command resolves to one copy while updates land in the other.
    if ($installed.Count) {
        $npmRuns = (& npm -v).Trim()
        Test-Check (-not $installed.ContainsKey('npm') -or $installed['npm'] -eq $npmRuns) ('the npm on PATH (' + $npmRuns + ') is the npm installed globally; a prefix copy the node shim never runs is removed or the bundled npm is updated')
        $desktopOcx = if ($IsWindows) { Join-Path $env:ProgramFiles 'OpenCodex\ocx.exe' }
        if ($manifest.opencodex.desktopOwnsRuntime -and $installed.ContainsKey($manifest.opencodex.package) -and $desktopOcx -and (Test-Path -LiteralPath $desktopOcx)) {
            $desktopVersion = ((& $desktopOcx --version) -split ' ')[-1]
            Test-Check ($installed[$manifest.opencodex.package] -eq $desktopVersion) ('opencodex npm copy matches the desktop runtime ' + $desktopVersion + '; repair: maintain.ps1 -Scope Npm -Mode Apply')
        }
        $modules = Join-Path (& npm prefix -g) 'node_modules'
        $retired = @(Get-ChildItem -LiteralPath $modules -Directory -Force -Filter '.*-*') + @(Get-ChildItem -LiteralPath $modules -Directory -Filter '@*' | ForEach-Object { Get-ChildItem -LiteralPath $_.FullName -Directory -Force -Filter '.*-*' })
        Test-Check ($retired.Count -eq 0) 'no retired npm folder holding a stopped update; repair: maintain.ps1 -Scope Npm -Mode Apply'
        $retired | ForEach-Object { Write-Info ('retired: ' + $_.FullName) }
        # Two packages can publish one command name; uninstalling either deletes the shared shim
        # (2026-11-22: removing pyright deleted pyright-langserver, which basedpyright also ships).
        $binDir = if ($IsWindows) { & npm prefix -g } else { Join-Path (& npm prefix -g) 'bin' }
        $missingBins = @(foreach ($name in $installed.Keys) {
            $pkgJson = Join-Path $modules (Join-Path $name 'package.json')
            if (-not (Test-Path -LiteralPath $pkgJson)) { continue }
            $bin = (Get-Content -LiteralPath $pkgJson -Raw | ConvertFrom-Json).bin
            $cmds = if ($bin -is [string]) { @(($name -split '/')[-1]) } elseif ($bin) { @($bin.PSObject.Properties.Name) } else { @() }
            foreach ($cmd in $cmds) { if (-not (Test-Path -LiteralPath (Join-Path $binDir $cmd))) { "$name -> $cmd" } }
        })
        Test-Check ($missingBins.Count -eq 0) 'every command a global npm package declares has its shim; repair: npm install -g <package> again'
        $missingBins | ForEach-Object { Write-Info ('missing: ' + $_) }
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
        $probeDir = Join-Path ([IO.Path]::GetTempPath()) 'agenv-lsp-probe'
        $probeSession = 'agenv-lsp-probe-' + [guid]::NewGuid().ToString('N')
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
