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

## CASE-13: Plugin update overwrites patches
- **Symptom**: A plugin update — notably a mid-session `/plugin` bump — reinstalls `hooks.json` un-patched, so the patch is lost and the hooks break again.
- **Fix**: Two triggers re-patch automatically: **SessionStart** at the start of every session, and **UserPromptSubmit** on the next prompt after a plugin's hooks change (CASE-26).
- **Mid-session caveat**: both triggers edit `hooks.json` on **disk**, but Claude Code has already loaded the hook config for the running session, so the fresh patch applies on the **next** session or immediately after [`/reload-plugins`](https://code.claude.com/docs/en/plugins-reference), which reloads hook/MCP/LSP config from disk without a restart. It reloads *config* only and does not re-fire SessionStart, which is why the per-prompt guard exists (CASE-26).

## CASE-14: Hand-patched files give a false impression
- **Symptom**: Works on the developer's machine, fails on everyone else's.
- **Root cause**: A manual fix bypasses the pipeline, so the pipeline itself was never exercised.
- **Fix**: Never repair a machine by hand. Reproduce as a fixture, fix the pipeline, let the fixture prove it.
