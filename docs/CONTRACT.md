# Contract

show-me-the-env keeps two roots apart. The application root is this repository: its `manifest.json` is the product manifest, owning the command name, the data-root variable, the `agenv-` task identities and scheduler policy, the desktop launchers, snapshot defaults and `profileLayout`, the catalog of files, directories and keys a profile may carry. The data root is one person's `.agenv` checkout: its own `manifest.json` (values, paths, packages, files, directories, derived artifacts), `configs/` and `secrets/`. Every script that reads a profile takes `-DataRoot <checkout>` or the `AGENV_DATA_ROOT` variable and stops when neither names one; nothing reads a profile from the application root. This document owns the restore, snapshot, and verification procedure.

## Preconditions

- Windows uses PowerShell 7 (`pwsh`), not Windows PowerShell 5.1.
- macOS/Linux use bash or zsh plus PowerShell 7. The POSIX entrypoint installs PowerShell through Homebrew when possible.
- Node.js, npm, and Git are required.

## Restore sequence

`bootstrap.ps1` runs these stages in order:

1. Check prerequisites.
2. Install the manifest's global npm packages.
3. Resolve every `env` entry, persist it where supported, update PATH with `CLI_PROXY_API_HOME`, and install each launcher declared in `desktopLaunchers` on the desktop, picking the file for the running platform; Windows gets a hardlink to the checkout file. A value shaped for one platform declares its counterpart as `<NAME>_POSIX`, and the running platform selects between the pair.
4. Apply Git identity and GPG signing configuration; import the public key before the secret key.
5. Restore configuration files, converting only portable `{{HOME*}}` tokens and preserving existing files as `.show-me-the-env.bak`.
6. Restore configuration directories and, on Windows, register the current user's hidden `agenv-cli-proxy-api` logon task from the product manifest's `tasks.cliProxyApi` rather than machine-specific XML; its launcher is the product file `tasks.cliProxyApi.launcherSource` names under `launchers/`, copied to the product's own location, so a profile never carries it.
7. Install Claude marketplaces and plugins, and add each `codexPlugins.remote` plugin the signed-in Codex account lacks. Those are recorded per ChatGPT account rather than in `config.toml`, so this step is what keeps them when Codex signs in with another account.
8. Install declared skill packages for detected agent homes.
9. Recreate derived runtime files and detect the declared desktop clients. OpenCodex Desktop owns the OCX runtime; bootstrap does not install or start the legacy OCX service.

Use `-SkipInstall` to omit package and plugin installation, `-SkipSecrets` to omit authentication and signing-key restoration, and `-DryRun` to print the complete plan without changing the machine.

## Runtime chain

- Claude Code connects directly to Anthropic.
- Codex connects to OpenCodex Desktop at the port in the profile's `opencodex.port`.
- OCX's proxy provider and CPA endpoint come from the profile's `opencodex.proxyProvider` and `opencodex.cpaBaseUrl`.
- CPA reads `config.yaml` from `CLI_PROXY_API_HOME` and authentication files from `~/.cli-proxy-api`.
- The Windows CPA task uses a logon trigger and the manifest's `999/PT1M` failure-restart policy. `PT1M` is not a periodic timer. OpenCodex Desktop is a separate client/runtime surface and is detected, not installed as a scheduled service.

The launchers are under `launchers/`. Windows invokes the scheduled task; macOS/Linux execute the CPA binary directly. Both resolve `CLI_PROXY_API_HOME` at runtime and contain no release-specific absolute path.

## Scheduled operation verification

The operator who registers a task records its expected result, due time, durable launcher path and the person who will check its receipt. At handoff the receiving operator takes that check. For a Windows one-shot, inspect the exact task with `Get-ScheduledTaskInfo -TaskName <name>` after its due time and compare the application receipt with the promised result. An exit code of 1 identifies a failure but does not contain its cause. Capture stderr to a durable file when registering the action. Before retiring a spent registration, export its XML, preserve its result and verify the task name is absent afterward. Recover a failed destructive action with a read-only preview and the original authorization condition.

## Snapshot boundary

Snapshot only hand-edited configuration and the four hand-edited Codex agents listed by the manifest. Do not snapshot files recreated by installation: skill packages, generated agent directories, plugin scripts, Paperthin runtime files, OCX service wrappers, or the model-picker cache. Their source and recreation command belong under `manifest.json > derived`. The machine a snapshot runs on is the source of truth for every inventory list the manifest keeps, so `snapshot.ps1` makes `npmGlobals`, `codexPlugins.enabled`, `codexPlugins.remote` and `claudePlugins.enabled` match it both ways: a version that moved is re-pinned, a package or plugin removed here leaves the list, and an optional file or directory no longer on the machine leaves `configs/`; a required one that is gone fails the snapshot until it is restored or its entry removed.

Snapshot defaults (repository name, provider fallback, local checkout, visibility) are read from the product manifest's `snapshotDefaults`, and secrets are excluded unless `$save` receives explicit confirmation.

`agenv save` refuses key stores, private keys and `identity.json`/`logins.json` records by what they are, secrets included or not, with one opening a person declares in their own profile manifest: a `files` or `dirs` entry under `secrets/` marked `keyMaterial`, a `held` record they keep in the data root itself (an identity or login register; a `.local` name cannot be held), and `signingKeys` (`repo` under `secrets/` and the fingerprints), whose public keys and owner trust gpg exports while the secret key files travel as a `keyMaterial` entry over `~/.gnupg/private-keys-v1.d`, still protected by their passphrase. Each needs `--include-secrets`, and a save that would write any `secrets/` path is refused with nothing written unless GitHub reports the data root's `origin` private; a public or internal remote, no remote and a `gh` that cannot answer all refuse. A save commits only the paths it wrote and `manifest.json`, so a local-only file in the checkout stays local. `agenv load --include-secrets` writes the key files, then imports the public keys and owner trust and fails unless gpg lists every named secret key.

## Verification

`verify.ps1 -Mode Live` checks every omo installer-marked command shim in `CODEX_LOCAL_BIN_DIR` (default `~/.local/bin`) for broken quote comparisons and missing or unparseable targets, including the runtime wrapper and retired component names; on Windows it also runs `ulw-loop.cmd help` (falling back to `omo-agent-toolkit.cmd help`) with NUL stdin and a 20-second timeout.

Run `pwsh -NoProfile -File ./scripts/verify.ps1 -Mode Repo` for product integrity: layout, the product manifest, the package boundary (`scripts/package-check.mjs`: the `npm pack --dry-run` payload equals `packaging/allowlist.json`, and no payload file or past commit holds a `configs/` or `secrets/` path, a symlink, a home path, a private key, a token or a planted canary) and the regression suites. Add `-DataRoot <checkout>` to check that profile's snapshots; `-Mode Live`, which requires a data root, adds machine parity and HTTP status checks, and on Windows fails a user PATH entry inside the temp folder the profile and the registry name, which only a test or sandbox run that wrote the real registry leaves. After an intentional machine-side change, run `scripts/snapshot.ps1 -DataRoot <checkout>`, inspect the diff, then verify before committing and pushing. Use `-IncludeSecrets` only after the `$save` confirmation.

The repository must not contain account-specific absolute home paths. Portable config paths use `{{HOME*}}` tokens; concrete paths are allowed only when they describe a restored mechanism rather than machine identity.

A machine that runs agent sessions unattended must not be restarted by Windows Update while someone is signed in, since that restart ends every session it hosts. On Windows, `verify.ps1 -Mode Live` fails unless the Windows Update policy key `HKLM\SOFTWARE\Policies\Microsoft\Windows\WindowsUpdate\AU` holds `AUOptions` 4 and `NoAutoRebootWithLoggedOnUsers` 1 with `NoAutoUpdate` not 1, the combination Microsoft documents for [preventing automatic restarts while a user is signed in](https://learn.microsoft.com/en-us/windows/deployment/update/waas-restart): updates still download and install, and the restart waits for the person, who also gets a non-failing line while a reboot is pending. `scripts/restart-guard.ps1` reads and judges the state and `scripts/restart-guard.test.ps1` plants every unguarded state against it. Deleting that `AU` key, elevated, undoes the guard.

## Platform coverage

PowerShell 7 is the shared implementation, so a check that passes on one platform does not prove the side effect landed on another. What is measured and what is not:

| Surface | Measured | Where |
| --- | --- | --- |
| `verify.ps1 -Mode Repo`, `bootstrap.ps1 -DryRun` against the synthetic profile in `test/fixtures/profile` | yes on Windows and Linux; no macOS run on record | CI matrix: windows-latest and ubuntu-latest on every push; the weekly macos-latest leg has not started in any run on record (since 2026-11-03), hosted minutes being refused for the account's spending limit, and it is skipped while `RUNNER_MODE` is self-hosted |
| `.sh` and `.command` syntax | yes on Linux | CI, ubuntu-latest; the macos-latest leg as above |
| `verify.ps1 -Mode Live`, scheduled task, PATH and env writes | yes, Windows only | the capture machine |
| POSIX side effects of a real restore: rc-file PATH append, env values reaching a new shell, `.command` double-click and its elevation prompt | no | a dry run never executes a step body, and no macOS or Linux machine has run one |

Treat every unmeasured row as unverified until a run on that platform says otherwise.

## Failure gates

### Working directories on Windows

Use a persistent per-user directory outside the OS temporary tree for an installed worktree that must survive cleanup or serve a later operation. Before trusting an existing installation, resolve and run the required tool in that tree; a surviving directory or launcher alone cannot establish that its package files remain. When retiring a worktree, check the repository registration and the exact directory separately. If Git released the registration but files remain, record their path and inspect them for untracked work or open handles before disposal. Leave system cleanup settings to the machine owner.

### Maintenance and source links

The repository kit (the CLAUDE link, ignore and line-ending rules, the commit hook, range checker and CI workflow) is the `repokit` skill; this repository carries its installed copies in `hooks/` and `.github/workflows/commits.yml`.

`$init` runs environment setup and reconciliation from an identified show-me-the-env checkout. Install Desktop entrypoints with `scripts/copy-desktop-launchers.ps1 -Shortcut`, previewing with `-DryRun`. Windows gets a hardlink to each checkout launcher, replacing a shortcut that targets it or a copy matching a committed version, and refusing any other differing file; a checkout that rewrites a launcher severs the link, and the next run relinks it. A hardlinked `.cmd` sees the Desktop as `%~dp0`, so a launcher that needs the checkout falls back to its default homes. POSIX uses executable shell wrappers that keep the original launcher's relative script paths. Reinstall after moving the checkout. Windows resolves the OS Desktop known folder, including redirected Desktops. Installation does not execute the launchers. Windows hardlink identity was checked on the capture machine; POSIX wrapper execution remains unverified.

Use `scripts/maintain.ps1 -Mode Audit` to compare every global npm installation with its publisher `latest` tag and CPA with GitHub's latest stable release. `-Mode Apply` installs each update on its own, so one failure stops only its package, and records verified versions for the manifest's own entries; a global the manifest does not list is updated and reported unlisted. Source-linked development packages are reported and preserved. An update runs every dependency install script, since npm 12 blocks those outside an `allowScripts` policy and a global install has no `package.json` to hold one. The same scope updates bun's global tree with `bun update -g` and trusts what it installed with `bun pm -g trust --all`, since bun blocks a dependency's lifecycle script outside that tree's `trustedDependencies`, and Apply fails while `bun pm -g untrusted` still lists one. On Windows, a process holding an updating package's executable is stopped first, except a CLI hosting live agent sessions, which is reported for the person to close; npm leaves a package folder it could not delete as `.<name>-<random>` with the held binary inside, and Apply stops its holders, found through the folder it came from because Windows keeps reporting a moved executable under its starting path, and deletes it. When the manifest says the OpenCodex desktop app owns the runtime, its npm copy follows the desktop's installed version rather than npm `latest`. A profile's `npmHolds` keeps a package on the newest release of one major, each hold naming the consumer that needs it there, such as TypeScript held at 6 because typescript-language-server falls back to a global `lib/tsserver.js` that TypeScript 7 no longer ships. This covers global npm tools and CPA; native apps (the OpenCodex desktop updates through `ocx update --desktop`), plugins, package-manager runtimes (npm itself updates inside the Node folder its shim runs) and OS updates require their own inventory and provider workflow. `verify.ps1 -Mode Live` fails while a global npm copy the shim never runs, an OpenCodex npm copy off the desktop version, or a retired npm folder remains.

Alongside `-Scope Npm` and `-Scope CliProxyApi`, `-Scope OmoShims` (included in `All`) audits installer-marked shims; `-Mode Apply` repairs quote comparisons, relinks missing targets to the same relative path in the newest installed omo cache version, or removes retired shims, without rewriting correct files. Every omo release deletes the cache directory those shims name, so `scripts/repair-omo-shim-task.ps1` registers the hidden `agenv-omo-shims` task (the product manifest's `tasks.omoShims`), which runs the same repair at logon and at minute 0 of every hour from an installed copy of `omo-shims.ps1` and logs to `~/.local/share/show-me-the-env/omo-shims.log`; bootstrap registers it and `verify.ps1 -Mode Live` fails while it is missing or its runner differs from the checkout.

For a burst of Windows Codex hook timeouts, run `node scripts/measure-codex-hook-bundle.mjs <installed-plugin-root> [...]` against the concrete cache version from the session. It reads each bundle once, reports elapsed time, bytes and the bundle-v1 digest, and warms the operating system file cache. Compare the digest to the registered hook content hash and measure the command separately. Codex includes content verification in the hook deadline. The measurement is diagnostic and does not write an approval or change a plugin.

### npm lifecycle payload replay

When a package update or rebuild fails after a successful install, treat package metadata and its executable payload as separate facts. Resolve the exact installed package and platform optional dependency, verify the executable exists and hash it before and after each lifecycle command, then replay the same installed artifact twice in a disposable prefix. A version banner or package.json entry does not prove payload integrity.

If a recovery restores a version-matched executable, perform that restore immediately before the intended update or rebuild and verify the consumer afterward; a recovery run can consume the asset again. Redirect every npm home, config, cache, prefix and temporary path, hash the real user config before and after, and remove only the owned fixture. Record explicit exit codes and cleanup receipts. Keep provider, package-manager argument, and lifecycle payload failures as separate cases until the same call path proves a shared cause.

Treat an update as a change to an executable and all its consumers: command lookup, persisted environment, startup registration, launcher bytes, configuration path and running process. The profile records the same version again as the tool's pin, which `agenv load` installs on the next machine: `maintain.ps1` moves it with the release, and `agenv save` moves each pinned tool forward to the version this machine runs, never back, since a shell started before an update still resolves the old binary on its inherited PATH. A downloaded file or correct version banner cannot prove the startup route works. Windows service reconciliation is shared by bootstrap and maintenance in `scripts/repair-service.ps1`; an existing task keeps its trigger, principal and settings. The launcher lives outside release directories and reads persisted user environment rather than trusting a scheduler process's inherited environment. `-Check` is read-only, and `-Start` refuses a port already occupied. Apply does not interrupt live requests; a running older image requires a controlled restart and a fresh health measurement. Authentication and inference are separate gates. POSIX activation remains pending until the actual login environment and service manager have been reconciled.

Repository checkouts own editable skill sources. `scripts/link-skills.mjs --source <skill directory>` audits installed copies; `--apply` links them into the selected runtime roots. A source may be one skill, a folder of skills or a grouped tree such as paperthin's `skills/<group>/<skill>`, `--source` repeats, and two sources shipping the same skill name fail. Pass repeated `--target` flags for different runtime layouts. Under `--link-mode junction` a skill links before its first commit, a link into another checkout is a conflict rather than a displacement, and `--prune` removes a link whose skill the source deleted or renamed. The checkouts every session loads while they are being written are the profile's `skillLinks.sources`, and `scripts/repair-skill-links-task.ps1` registers the hidden `agenv-skill-links` task (the product manifest's `tasks.skillLinks`) that runs the junction pass over them at logon and at minute 0 of every hour from an installed copy, logging to `~/.local/share/show-me-the-env/skill-links.log`; bootstrap registers it and `verify.ps1 -Mode Live` fails while it is missing or its runner differs from the checkout. Live verification also fetches each source's origin and fails when its default branch contains a skill folder absent from that checkout, naming the skill, behind count and last catchup refusal when logged. It also fails on a checkout beside those sources that carries a plugin manifest or a `SKILL.md` and holds its configured author's commits but reaches no agent: not a source, not installed as a plugin of its name or from a marketplace, skill package or skills CLI source among its remotes, and not named in `skillLinks.exclude` with a reason (`scripts/unlisted-skill-checkouts.mjs`, one count per repository). A plugin marketplace that reads a local git checkout is updated by nobody, so Live verification compares each such checkout's plugin version with its source repository's latest GitHub release (the upstream remote, else the origin) and fails one behind it or a fork with no upstream remote (`scripts/local-marketplace-drift.mjs`); a local marketplace that is no checkout belongs to its host and is skipped. It never commits source repositories, and it never silently substitutes a copy or assumes an installed folder is linked.

`--link-mode` selects what carries identity, and the two modes fail differently. `hardlink`, the default, links each tracked file and gates on shared device and inode, because equal hashes prove equal content only; it rejects conflicting bytes and preserves a replaced directory symlink as a recoverable local backup. It cannot cross filesystems and does not propagate file creation, deletion or inode replacement, so it is rerun after checkout, installation or an atomic editor save. `junction` links the skill directory itself, so every later source change arrives without a rerun and there is no per-file identity to lose; it preserves any existing install whole under `skill-link-backups.local` and reports how many files differed, then gates on the target resolving to the source. Prefer it wherever the checkout stays put, and keep `hardlink` where the installed copy must survive the source moving away. NTFS junctions and hardlinks are the measured Windows implementations, with POSIX behavior still unverified.

Prior art: the [ScheduledTasks API](https://learn.microsoft.com/powershell/module/scheduledtasks/set-scheduledtask) owns task mutation, [npm view](https://docs.npmjs.com/cli/commands/npm-view) owns package metadata, the [GitHub release asset API](https://docs.github.com/rest/releases/assets) owns archive digests, and [Node filesystem links](https://nodejs.org/api/fs.html#fspromiseslinkexistingpath-newpath) own identity-preserving installation. show-me-the-env coordinates these mechanisms rather than implementing replacements.

- Before preparing an isolated reviewer or diagnosing a model failure, pass the [runtime boundary preflight](#runtime-boundary-preflight). Repository verification and host HTTP health do not cover a different runtime or its sandbox.
- Before changing a CPA release, run repository verification and `bootstrap.ps1 -DryRun`; the dry run must show the manifest-selected home and complete task plan.
- After restore, compare the user environment, PATH, task action, trigger, restart policy, and CPA HTTP status.
- If a model is missing from a picker, compare the picker cache write time with OCX's `modelDiscovery.knownModels` update time before investigating CPA or the provider.
- Treat generated service wrappers, runtime caches, and scheduled-task XML containing a machine SID or captured release path as derived artifacts, not restore inputs.

### Language servers

When several local MCP servers fail together with `program not found`, read their launch manifests and test the shared executable from the affected runtime before changing plugin settings. A failed Node installer can remove `node.exe` and its PATH entry while plugin files remain intact. Restore the official executable and persisted PATH, then prove each affected server with MCP `initialize` and `tools/list` using its configured command, arguments, and plugin working directory. Restart the affected Codex client after repair: a successful fresh handshake does not reconnect an already failed session. Live verification executes Node as well as resolving its path; plugin initialization still requires the protocol check.

`configs/codex/lsp-client.json` is the language-server config every project on the machine inherits; a project's `.codex/lsp-client.json` only tunes builtin servers. It names TypeScript only as `tsserver.fallbackPath`, so each project's own TypeScript answers first and the copy in `~/.codex/lsp-runtime` covers a project without one or with a 7.x release that ships no tsserver. astro-ls accepts a single fixed `typescript.tsdk`, so it points at `lsp-runtime/tsdk`, a shim that loads the workspace's TypeScript and falls back to the same copy. `verify.ps1` rejects a config that breaks either rule.

The other runtime files work around the omo client rather than a language, and each goes once the upstream behaviour it answers changes. `null-lsp.mjs` answers files without an extension, which the post-edit hook otherwise reports as a blocking "no server configured". `unversion-diagnostics.mjs` strips `version` from astro-ls diagnostics, because the client keeps the first versioned publish and Volar servers publish an empty set before the real one. `pses-stdio.ps1` starts PowerShell Editor Services with profile loading turned off in the config: PSES loads profiles inside `initialize`, and a profile that shells out, such as the conda hook, hangs under the daemon's reduced environment.

The omo LSP daemon is shared by every Codex and OpenCode session and caches each binary lookup, a miss included, while config edits are read per request. After installing, removing or moving a server binary, stop the `lsp-daemon` process running `daemon` and let the next request start a fresh one, then run `verify.ps1 -Mode Live`. It proves the setup through the same post-edit hook Codex runs: each configured language must turn a known error into a blocking diagnostic, and a file without an extension must stay silent. Marksman's findings are warnings, which the hook never blocks on, so Markdown is not probed.

## Runtime boundary preflight

Use this order before downloading review tools, copying credentials, preparing a workspace, or dispatching an expensive review:

1. Identify the actual executable, OS, shell, working directory, runtime home, permission profile and configured provider route. A Windows executable invoked from WSL still runs on Windows; it does not prove Linux connectivity. Compare the active route with the manifest before selecting the endpoint to probe. Keep config bodies and credentials out of evidence.
2. Probe the same endpoint from the host and from the runtime that will make model requests. Record command exit and HTTP status separately. Refusal or timeout is a transport failure; an HTTP authentication rejection proves reachability but not usable credentials. A models-list response does not prove inference works.
3. Exercise the required file-access primitive inside the exact normal reviewer sandbox with a disposable fixture. For a descriptor-based intake contract, verify the no-follow directory chain and same-descriptor read; an ordinary file read is not a substitute. Check that a forbidden write is denied. Host permission to start WSL does not prove that a sandboxed Windows child may start it. Use a native Linux CLI when that is the supported runtime, then repeat these checks there.
4. Once transport and file access pass, prepare only the required isolated runtime and credentials under its normal policy. Make one minimal inference request with the selected model before launching the review wave. Keep HTTP reachability, inference, full artifact retrieval and the reviewer verdict as separate gates. Do not count a process exiting successfully while reporting INCONCLUSIVE as approval.

When a gate fails, preserve the failing command, runtime identity and result locally. Retry only after a relevant input changes or with a materially different supported path. Rebuilding temporary infrastructure against the same failed prerequisite is not progress. Prefer platform-supported configuration before downloading a relay; do not disable Defender, firewall or sandbox controls to manufacture a pass.

### Windows-hosted provider from WSL

For Windows 11 22H2 or later, [Microsoft's mirrored networking](https://learn.microsoft.com/en-us/windows/wsl/networking#mirrored-mode-networking) supports Linux-to-Windows IPv4 loopback access. Check the installed OS/WSL versions and existing configuration first. With the user's authorization, merge this setting into the existing `[wsl2]` section of `%USERPROFILE%\.wslconfig`; preserve unrelated settings and avoid a second section:

```ini
[wsl2]
networkingMode=mirrored
```

This is a host-wide WSL setting, not a per-project file. It is not currently captured or applied by the manifest/bootstrap. Preserve the previous value or absence before changing it. Save running WSL and Docker work before `wsl --shutdown`, which stops all WSL distributions; the new configuration applies when WSL starts again. To reverse the change, restore the previous value or remove only the added setting and restart WSL. See Microsoft's [configuration scope and restart rules](https://learn.microsoft.com/en-us/windows/wsl/wsl-config).

From the repository root in PowerShell 7, select an installed WSL distribution and probe the manifest's OCX endpoint with the Linux `curl` executable:

```powershell
$reviewManifest = Get-Content -LiteralPath ./manifest.json -Raw | ConvertFrom-Json
$reviewDistro = 'Ubuntu' # Use the installed distribution selected for the review.
$reviewUri = "http://127.0.0.1:$($reviewManifest.opencodex.port)/v1/models"
$reviewStatus = & wsl.exe -d $reviewDistro --exec /usr/bin/curl --noproxy '*' -sS --max-time 10 -o /dev/null -w '%{http_code}' $reviewUri
$reviewExit = $LASTEXITCODE
if ($reviewExit -ne 0 -or ($reviewStatus -join '').Trim() -ne '200') {
    throw "WSL endpoint preflight failed: curl exit=$reviewExit; require exactly HTTP 200."
}
```

The probe uses `--exec` to bypass the distribution shell, preserving the literal `*` argument, emits no response body and avoids an escaped newline crossing multiple shells. Success clears this endpoint gate only. If it fails, inspect the specific listener, route and applicable firewall rule; do not expose the provider on all LAN interfaces as a default workaround.

When mirrored mode cannot start, WSL falls back to `networkingMode=None` and the distribution has loopback only: no `eth0` address, no DNS, and every download fails with `EAI_AGAIN`. The only true line is on stderr at VM start (`CreateInstance/CreateVm/ConfigureNetworking/0x8007054f`, shown with `$env:WSL_UTF8=1; wsl --shutdown; wsl -d <distro> -e true`), and no Windows event log records it. The failing call is the host's reservation of 4095 contiguous ports for the guest ([microsoft/WSL#41812](https://github.com/microsoft/WSL/issues/41812)): it tries fixed windows on a 1365-port step and refuses every window that holds a listening port, an excluded range or a port in use, so one desktop app listening in the last free window is enough. Read the cause with the reservation itself, `HcnReserveGuestNetworkServicePortRange` from `computenetwork.dll` with 4095 ports through the P/Invoke the issue gives, run elevated, which answers `0x8007054F` while 3071 succeeds, then list each window's holders with `Get-NetTCPConnection` and `Get-NetUDPEndpoint`. Restarting `hns` or `winnat` and widening `netsh int ipv4 set dynamicport` changed nothing on this machine; stopping the holder and keeping it out of startup did. Measured 2026-11-02: `SOOPLiveLauncher` listened on 26737, the only port in 24145-28240, every other window held listeners or exclusions, and with it stopped the reservation took 24145-28240 and Ubuntu came up with DNS, a 200 from registry.npmjs.org and the CPA port on loopback; its startup entry is disabled in `HKCU\...\Explorer\StartupApproved\Run`, so it comes back only when it is opened by hand.

[Developer Mode](https://learn.microsoft.com/en-us/windows/advanced-settings/developer-mode) enables development capabilities; it is not the WSL networking setting or a Defender exclusion. Do not infer that toggling it fixed connectivity when several settings changed together. Neither enabling it nor recording it in a memo makes it a prerequisite for this HTTP probe.

### Complete review evidence

Before dispatch, bind the target path and live digest to a fresh launch identity and the actual workspace/runtime home. Exercise the output route as well as the file reader: each enclosing tool call has its own output budget, and a sufficiently large inner budget cannot compensate for an outer truncation. Emit the raw text payload rather than serializing its wrapper. Require the complete artifact boundary, expected byte count and matching digest at the receiver; a reader receipt alone proves neither delivery nor review.

Use the invoked review workflow's existing intake, convergence and approval contract instead of maintaining a competing copy here. Record each actual process/session receipt and terminal verdict against its artifact identity. A changed artifact invalidates old coverage. A network repair authorizes retrying an intake, not inheriting an approval from a failed run.

Temporary workspaces, credential copies and process handles are owned runtime state. Record their location and process identity, verify that identity before cleanup, and invalidate stale handles after WSL shutdown or restart. Recreate only what the next proven step needs. Keep failure evidence and recovery notes local; publish the reusable procedure without session IDs, machine paths, credentials or historical verdicts.
