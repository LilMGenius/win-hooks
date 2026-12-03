# Hook Commands

## CASE-07: `.sh` scripts called directly
- **Symptom**: Hook fails — cmd.exe cannot execute `.sh` files.
- **Fix**: `isIncompatible` flags any command containing `.sh`; `patchAll` records an **extensionless** hook name in `_hooks/hooks.map.json` and repoints the hook at the `run-hook.cmd` polyglot with that name as its argument. The name must stay extensionless: Claude Code's Windows auto-detection prepends `bash` to anything containing `.sh`, which would double-dispatch.

## CASE-08: Bare Unix commands not in PATH
- **Symptom**: Hook fails — command not found (`semgrep`, `shellcheck`).
- **Fix**: `isIncompatible` takes an injected `isInstalled` probe (`hasCommand` in production, a stub in tests) and flags a bare binary only when it genuinely is missing. The descriptor keeps the dependency as `{requires, command}`, and `hooks/run.mjs` re-checks it at run time and exits 0 quietly, so a missing optional dependency does not fail the hook on every invocation.

