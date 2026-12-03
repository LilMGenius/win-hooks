# Plugin Discovery & Hosts

## CASE-11: `$CLAUDE_PLUGIN_ROOT` not available in the Bash tool
- **Symptom**: `/win-hooks:patch` fails — the variable is empty when a slash command runs.
- **Fix**: Every heal writes its own install path to `~/.claude/win-hooks/root`, and the command and skill read that one file, replacing three separate awk passes over `installed_plugins.json`.

## CASE-06: installed_plugins.json v2 format
- **Symptom**: The scanner finds zero plugins and every check passes vacuously.
- **Root cause**: v2 wraps plugins under `{"version": 2, "plugins": {...}}`, which the old `": [` pattern match did not see.
- **Fix**: `src/hosts.mjs` parses the file and branches on `version`, so both layouts — and a minified file — work.

## CASE-12: Multiple cached plugin versions
- **Symptom**: Patching one version doesn't fix the active one.
- **Root cause**: The cache holds several version directories; only the one listed in `installed_plugins.json` is active.
- **Fix**: Enumeration reads `installed_plugins.json` for active install paths, never the cache directory listing.

## CASE-28: Codex plugins ship Unix-only hook commands
- **Symptom**: A Codex plugin hook works on macOS/Linux but fails on Windows when the command calls `bash`, a `.sh` file, or a plugin-root script with no Windows dispatch path.
- **Root cause**: A Codex hook entry may define a portable `command` and an optional `commandWindows`. Plugins shipping only `command` still rely on Unix shell behavior.
- **Fix**: The same engine with a different host descriptor. `src/hosts.mjs` enumerates Codex plugins via `codex plugin list --json`, then reads each manifest's declared hooks path — a string **or an array**, one file per event being the idiomatic layout. Patching leaves `command` untouched and adds `commandWindows` pointing at `_codex_hooks/run-hook.cmd` with backslashes, prefixed `cmd /c` (CASE-31). Backups go to `hooks.json.codex-win-hooks.bak`. Python hooks get the same functionally probed absolute interpreter as CASE-09, and verification runs the identical issue-type vocabulary.
- **Windows note**: `codex` on Windows is a `.cmd` shim, which `spawnSync` cannot execute directly — enumeration goes through `cmd.exe /d /s /c` with a fixed command string, so there is no injection surface.

## CASE-33: Codex stops dispatching a hook whose manifest changed, and says nothing
- **Symptom**: after a win-hooks upgrade, Codex runs no win-hooks hook at all — no announcement, no heartbeat line, no error, and no warning that anything was skipped. Claude Code on the same machine keeps healing normally.
- **Root cause**: Codex gates hook dispatch on a hash it recorded when the hook was first trusted, kept per event in `config.toml` under `[hooks.state."<plugin>@<marketplace>:<hooks file>:<event>:0:0"]`. Any edit to the shipped manifest invalidates it, and an **untrusted hook is skipped silently** rather than refused. Measured on codex-cli 0.150.1 in a clean `CODEX_HOME`: with `--dangerously-bypass-hook-trust` the SessionStart hook fires; without it, zero hook lines and no diagnostic. `codex plugin` has no trust subcommand, so that flag is the only escape a user has.
- **Ruling**: win-hooks never writes `trusted_hash`. A repair tool that can grant itself hook trust is a supply-chain hole, and repairing Windows does not make the write something else. **Diagnosis, never privilege** — and because the next session to meet this symptom will reach for exactly that write, the gate gets it, not a sentence here: no shipped module may name `trusted_hash` or `hooks.state`, and the one module that names `config.toml` cannot write.
- **Reporting**: one manifest change invalidates **both** Codex entries at once, so win-hooks cannot report its own untrust from inside its own Codex hooks. The surfaces that survive carry it instead: `patch` and `status`, which a person runs directly, and the Claude Code SessionStart hook, which heals both hosts from the one host still dispatching.
- **Rejected**: re-deriving the hash so a heal could re-trust itself. It is the wrong thing to want, and it is not available either — sha256 over the command string, over `commandWindows`, over the hook object, over the manifest bytes, and over file-plus-event-key all miss.
- **Note**: a host's trust policy is not a Windows defect, so this adds **no issue type**.

## CASE-35: every hook of an open Codex session exits 1 after another Codex process upgraded the plugin
- **Symptom**: an open session prints `Hook failed └ hook exited with code 1` on every hook of one plugin, several per tool call, from one moment on; a new session is fine. Nothing names the hook or the cause, because Codex hides the hook's stderr.
- **Root cause**: Codex expands `${PLUGIN_ROOT}` to the versioned cache directory once, when a session loads its hooks (openai/codex#31383). Any other Codex process that starts later (the desktop app, `codex exec`, a new TUI) resyncs a Git marketplace, installs the next version and deletes the old one, so the open session's hooks name files that are gone. Under the session's PowerShell a missing script is a failed native command, which `pwsh -Command` turns into exit 1. Measured 2026-11-19: the desktop app started at 05:27:19, `omo/5.1.77` was created at 05:27:48 and `omo/5.1.75` emptied at 05:27:53, and a TUI session opened the evening before failed every omo hook from then on; replaying its commands gave exit 1 under 5.1.75 and exit 0 under 5.1.77.
- **Fix**: every heal, the per-prompt one included, links each directory of the newest installed version into every emptied version directory with a junction (`src/stale.mjs`), so the open sessions run the installed code until they end. It runs before the `--changed-only` guard, because the upgrade moves nothing the guard watches. A version directory holding any real file is left alone, and the restored one gets no `.codex-plugin`, so Codex never reads it as installed; Codex's own cleanup removes a junction without following it.
- **Limit**: Windows usually leaves the old directory on disk because a process the open session started still holds it. When nothing held it and it is gone, [CASE-36](#case-36-an-upgrade-removed-the-version-root-whole-and-patch-said-healthy) restores it from the record of installed version roots that every heal keeps, within the limit stated there.
- **Note**: a Codex cache lifetime defect, not a Windows hook incompatibility, so it adds **no issue type**; the repair prints one `relinked` line to stderr and counts `restored` in the heartbeat. Remove it once openai/codex#31383 ships.

## CASE-13: Plugin update overwrites patches
- **Symptom**: A plugin update — notably a mid-session `/plugin` bump — reinstalls `hooks.json` un-patched, so the patch is lost and the hooks break again.
- **Fix**: Two triggers re-patch automatically: **SessionStart** at the start of every session, and **UserPromptSubmit** on the next prompt after a plugin's hooks change (CASE-26).
- **Mid-session caveat**: both triggers edit `hooks.json` on **disk**, but Claude Code has already loaded the hook config for the running session, so the fresh patch applies on the **next** session or immediately after [`/reload-plugins`](https://code.claude.com/docs/en/plugins-reference), which reloads hook/MCP/LSP config from disk without a restart. It reloads *config* only and does not re-fire SessionStart, which is why the per-prompt guard exists (CASE-26).

## CASE-14: Hand-patched files give a false impression
- **Symptom**: Works on the developer's machine, fails on everyone else's.
- **Root cause**: A manual fix bypasses the pipeline, so the pipeline itself was never exercised.
- **Fix**: Never repair a machine by hand. Reproduce as a fixture, fix the pipeline, let the fixture prove it.
