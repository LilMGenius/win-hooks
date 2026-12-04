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
6. Restore configuration directories and, on Windows, register the current user's hidden `agenv-cli-proxy-api` logon task from the product manifest's `tasks.cliProxyApi` rather than machine-specific XML; its launcher is the product file `tasks.cliProxyApi.launcherSource` names under `launchers/`, copied to the product's own location, so a profile never carries it. The other programs the person keeps running follow the profile's `keepRunning` list (Programs kept running, below), which `agenv load` applies.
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

The hidden `agenv-quota-guard` task (`tasks.quotaGuard`) runs `scripts/quota-guard.mjs` from an installed copy every 15 minutes on the quarter hours, with `launchers/cli-proxy-api-quota.cmd` copied beside it. Each pass reads every Claude account the proxy serves (weekly share, Fable share, reset tickets, and an account hold, read by counting the tokens of one word, which generates nothing), appends one line to `quota-guard.log` and keeps `state.json` in `tasks.quotaGuard.dir`, the readings `agenv run` reads as `models.shareFile`. It raises one alert line and a notification each time an account falls under 10%, every account together under 20%, the accounts with share left fall short of their last 30 minutes of use (naming the account to reset: the one with a reset ticket and the least share), a Fable share falls under 20% on an account serving Fable, or a share jumps back to 90% or more after a reset. When the model API answers an account with a hold (error code `organization_on_hold`), it raises one HOLD alert and takes that account out of the proxy's rotation by giving its auth file a priority under every other account's, so new sessions go to the others (a session the proxy already keeps on that account stays there), and it puts the old priority back the first pass the account reads a share without the hold; an account the profile's `cliProxyApi.keepInRotation` names gets the alert only. It never turns an account off, signs it out, removes its auth file or stops any work. `scripts/repair-quota-guard-task.ps1` registers it with the auth folder the profile's `cliProxyApi.authDir` names and one `--keep` for each `keepInRotation` account, and `verify.ps1 -Mode Live` fails while it is missing or differs.

## Programs kept running

The profile's `keepRunning` list names each background program the person keeps running across reboots, one object per program (`schemas/profile-manifest.schema.json`):

| Field | Meaning |
| --- | --- |
| `id` | Lowercase words joined by hyphens; the program's task is `agenv-<id>`. |
| `start` | The command that starts it, program first. The program is a bare name, an absolute path or a `{HOME}` path; a bare name is resolved to its absolute path when the task is written, so the logon PATH never decides it, and `{HOME}` expands like every other profile path. |
| `health` | Optional command that exits 0 while the program answers. |
| `ownedBy` | The service or task that already keeps the program running (a Windows service, the program's own restart task). Such an entry has no `start`: agenv never registers a second copy and only runs its `health`. |
| `replaces` | Optional names of hand-made tasks the entry takes over; `agenv load` deletes each only after `agenv-<id>` is registered and its `health` answers. |

On Windows `agenv load` makes each entry with a `start` the hidden current-user logon task `agenv-<id>` (`src/platform/keep-running.mjs`): `wscript.exe` runs the product launcher `launchers/keep-running.vbs`, installed where `tasks.keepRunning.launcher` names, which starts the command with no window (a `start` word therefore cannot hold a double quote). The policy is `tasks.cliProxyApi`'s: `999/PT1M` failure restart, runs and keeps running on battery, no time limit. Task Scheduler's own failure restart starts again only a task that failed to start, not one whose program exited with a code other than 0 (measured 2026-12-05 on a runner: last result 1, no restart in 160 seconds), so the launcher applies the same count and interval itself: a program that exits 0 is done, any other exit starts it again one interval later, up to the count. The task keeps the policy for a task that fails to start, and the principal is the person registering it at least privilege, so no administrator right is needed, and the description `agenv keepRunning <id>` marks it as this list's. A registration that already matches is not written again; one that differs in its action, trigger, restart, battery or time-limit settings is written over with `schtasks /Create /XML`. When `health` does not answer, load starts the task and waits up to 30 seconds for it. A task the list marked whose entry left the profile, or now names an `ownedBy` owner (a program whose own service took over), is ended, so its launcher starts the program no more, and unregistered; a program the launcher already started keeps running until it ends or the person stops it; `keepRunning: []` unregisters every one, and a profile without the key leaves them alone. No task the list did not mark is read or touched, except the ones an entry `replaces`.

On macOS and Linux an entry with a `start` is reported unsupported: agenv has no tested launchd agent or systemd user unit with a failure restart for it, so the person keeps it running with their own and names that owner in `ownedBy`. An `ownedBy` entry is checked on every platform.

`agenv save` keeps the declared entries as written and adds one entry for each marked `agenv-<id>` task the profile lacks, with the command its task runs and home paths written as `{HOME}`; it never makes an entry from any other scheduled task and runs no health command. `verify.ps1 -Mode Live` runs `scripts/keep-running-check.mjs`, which fails while an entry's task is missing or differs, a `health` does not answer, or a marked task outlives its entry.

`agenv run --routes` and `agenv run --queue <file> --watch` hold one lock each per settings or queue file under the state root, so either can be a `keepRunning` entry and still run once: a second copy, such as the logon task beside a hand-started one, exits with code 75 before it opens a port, a tunnel or a log line, and the task's failure restart starts it again each minute until the first copy ends.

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

Use `scripts/maintain.ps1 -Mode Audit` to compare every global npm installation with its publisher `latest` tag and CPA with GitHub's latest stable release. `-Mode Apply` installs each update on its own, so one failure stops only its package, and records verified versions for the manifest's own entries; a global the manifest does not list is updated and reported unlisted. Source-linked development packages are reported and preserved. An update runs every dependency install script, since npm 12 blocks those outside an `allowScripts` policy and a global install has no `package.json` to hold one. The same scope updates bun's global tree with `bun update -g` and, while `bun pm -g untrusted` lists a blocked script, trusts what it installed with `bun pm -g trust --all`, since bun blocks a dependency's lifecycle script outside that tree's `trustedDependencies` and its trust command exits 1 when nothing is left to trust. Apply fails while `bun pm -g untrusted` still lists one. On Windows, a process holding an updating package's executable is stopped first, except a CLI hosting live agent sessions, which is reported for the person to close; npm leaves a package folder it could not delete as `.<name>-<random>` with the held binary inside, and Apply stops its holders, found through the folder it came from because Windows keeps reporting a moved executable under its starting path, and deletes it. When the manifest says the OpenCodex desktop app owns the runtime, its npm copy follows the desktop's installed version rather than npm `latest`. A profile's `npmHolds` keeps a package on the newest release of one major, each hold naming the consumer that needs it there, such as TypeScript held at 6 because typescript-language-server falls back to a global `lib/tsserver.js` that TypeScript 7 no longer ships. This covers global npm tools and CPA; native apps (the OpenCodex desktop updates through `ocx update --desktop`), plugins, package-manager runtimes (npm itself updates inside the Node folder its shim runs) and OS updates require their own inventory and provider workflow. `verify.ps1 -Mode Live` fails while a global npm copy the shim never runs, an OpenCodex npm copy off the desktop version, or a retired npm folder remains.

Alongside `-Scope Npm` and `-Scope CliProxyApi`, `-Scope OmoShims` (included in `All`) audits installer-marked shims; `-Mode Apply` repairs quote comparisons, relinks missing targets to the same relative path in the newest installed omo cache version, or removes retired shims, without rewriting correct files. Every omo release deletes the cache directory those shims name, so `scripts/repair-omo-shim-task.ps1` registers the hidden `agenv-omo-shims` task (the product manifest's `tasks.omoShims`), which runs the same repair at logon and at minute 0 of every hour from an installed copy of `omo-shims.ps1` and logs to `~/.local/share/show-me-the-env/omo-shims.log`; bootstrap registers it and `verify.ps1 -Mode Live` fails while it is missing or its runner differs from the checkout.

For a burst of Windows Codex hook timeouts, run `node scripts/measure-codex-hook-bundle.mjs <installed-plugin-root> [...]` against the concrete cache version from the session. It reads each bundle once, reports elapsed time, bytes and the bundle-v1 digest, and warms the operating system file cache. Compare the digest to the registered hook content hash and measure the command separately. Codex includes content verification in the hook deadline. The measurement is diagnostic and does not write an approval or change a plugin.

### Updates, lifecycle replay and skill links

The procedure for a failed update or rebuild after a successful install, treating an update as a change to an executable and its consumers, linking skill sources on this machine (`scripts/link-skills.mjs`) and on the runners (`scripts/runner-skills.mjs`), and the checks `verify.ps1 -Mode Live` makes over them is [`UPDATES.md`](./UPDATES.md).

### Language servers

When several local MCP servers fail together with `program not found`, read their launch manifests and test the shared executable from the affected runtime before changing plugin settings. A failed Node installer can remove `node.exe` and its PATH entry while plugin files remain intact. Restore the official executable and persisted PATH, then prove each affected server with MCP `initialize` and `tools/list` using its configured command, arguments, and plugin working directory. Restart the affected Codex client after repair: a successful fresh handshake does not reconnect an already failed session. Live verification executes Node as well as resolving its path; plugin initialization still requires the protocol check.

`configs/codex/lsp-client.json` is the language-server config every project on the machine inherits; a project's `.codex/lsp-client.json` only tunes builtin servers. It names TypeScript only as `tsserver.fallbackPath`, so each project's own TypeScript answers first and the copy in `~/.codex/lsp-runtime` covers a project without one or with a 7.x release that ships no tsserver. astro-ls accepts a single fixed `typescript.tsdk`, so it points at `lsp-runtime/tsdk`, a shim that loads the workspace's TypeScript and falls back to the same copy. `verify.ps1` rejects a config that breaks either rule.

The other runtime files work around the omo client rather than a language, and each goes once the upstream behaviour it answers changes. `null-lsp.mjs` answers files without an extension, which the post-edit hook otherwise reports as a blocking "no server configured". `unversion-diagnostics.mjs` strips `version` from astro-ls diagnostics, because the client keeps the first versioned publish and Volar servers publish an empty set before the real one. `pses-stdio.ps1` starts PowerShell Editor Services with profile loading turned off in the config: PSES loads profiles inside `initialize`, and a profile that shells out, such as the conda hook, hangs under the daemon's reduced environment.

The omo LSP daemon is shared by every Codex and OpenCode session and caches each binary lookup, a miss included, while config edits are read per request. After installing, removing or moving a server binary, stop the `lsp-daemon` process running `daemon` and let the next request start a fresh one, then run `verify.ps1 -Mode Live`. It proves the setup through the same post-edit hook Codex runs: each configured language must turn a known error into a blocking diagnostic, and a file without an extension must stay silent. Marksman's findings are warnings, which the hook never blocks on, so Markdown is not probed.

## Runtime boundary preflight

The order to follow before downloading review tools, copying credentials or dispatching a review, the Windows-hosted provider from WSL and complete review evidence are in [`RUNTIME-PREFLIGHT.md`](./RUNTIME-PREFLIGHT.md).
