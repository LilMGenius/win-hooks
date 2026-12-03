# Hook Commands

## CASE-07: `.sh` scripts called directly
- **Symptom**: Hook fails — cmd.exe cannot execute `.sh` files.
- **Fix**: `isIncompatible` flags any command containing `.sh`; `patchAll` records an **extensionless** hook name in `_hooks/hooks.map.json` and repoints the hook at the `run-hook.cmd` polyglot with that name as its argument. The name must stay extensionless: Claude Code's Windows auto-detection prepends `bash` to anything containing `.sh`, which would double-dispatch.

