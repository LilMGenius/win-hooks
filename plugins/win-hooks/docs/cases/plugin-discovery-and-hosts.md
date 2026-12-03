# Plugin Discovery & Hosts

## CASE-11: `$CLAUDE_PLUGIN_ROOT` not available in the Bash tool
- **Symptom**: `/win-hooks:patch` fails — the variable is empty when a slash command runs.
- **Fix**: Every heal writes its own install path to `~/.claude/win-hooks/root`, and the command and skill read that one file, replacing three separate awk passes over `installed_plugins.json`.

## CASE-06: installed_plugins.json v2 format
- **Symptom**: The scanner finds zero plugins and every check passes vacuously.
- **Root cause**: v2 wraps plugins under `{"version": 2, "plugins": {...}}`, which the old `": [` pattern match did not see.
- **Fix**: `src/hosts.mjs` parses the file and branches on `version`, so both layouts — and a minified file — work.

