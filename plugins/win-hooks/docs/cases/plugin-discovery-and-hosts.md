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

## CASE-13: Plugin update overwrites patches
- **Symptom**: A plugin update — notably a mid-session `/plugin` bump — reinstalls `hooks.json` un-patched, so the patch is lost and the hooks break again.
- **Fix**: Two triggers re-patch automatically: **SessionStart** at the start of every session, and **UserPromptSubmit** on the next prompt after a plugin's hooks change (CASE-26).
- **Mid-session caveat**: both triggers edit `hooks.json` on **disk**, but Claude Code has already loaded the hook config for the running session, so the fresh patch applies on the **next** session or immediately after [`/reload-plugins`](https://code.claude.com/docs/en/plugins-reference), which reloads hook/MCP/LSP config from disk without a restart. It reloads *config* only and does not re-fire SessionStart, which is why the per-prompt guard exists (CASE-26).

## CASE-14: Hand-patched files give a false impression
- **Symptom**: Works on the developer's machine, fails on everyone else's.
- **Root cause**: A manual fix bypasses the pipeline, so the pipeline itself was never exercised.
- **Fix**: Never repair a machine by hand. Reproduce as a fixture, fix the pipeline, let the fixture prove it.
