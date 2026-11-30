# Hook Commands

## CASE-07: `.sh` scripts called directly
- **Symptom**: Hook fails — cmd.exe cannot execute `.sh` files.
- **Fix**: `isIncompatible` flags any command containing `.sh`; `patchAll` records an **extensionless** hook name in `_hooks/hooks.map.json` and repoints the hook at the `run-hook.cmd` polyglot with that name as its argument. The name must stay extensionless: Claude Code's Windows auto-detection prepends `bash` to anything containing `.sh`, which would double-dispatch.

## CASE-08: Bare Unix commands not in PATH
- **Symptom**: Hook fails — command not found (`semgrep`, `shellcheck`).
- **Fix**: `isIncompatible` takes an injected `isInstalled` probe (`hasCommand` in production, a stub in tests) and flags a bare binary only when it genuinely is missing. The descriptor keeps the dependency as `{requires, command}`, and `hooks/run.mjs` re-checks it at run time and exits 0 quietly, so a missing optional dependency does not fail the hook on every invocation.

## CASE-09: `python3` not found / shadowed by Microsoft Store stub
- **Symptom**: Plugins calling `python3` fail. Either `python3` is absent (Windows often ships only `python.exe`), or it resolves to the **Microsoft Store App Execution Alias stub** — a reparse point under `%LOCALAPPDATA%\Microsoft\WindowsApps\python3.exe` that satisfies `where` but, when run, only prints `Python was not found; run without arguments to install from the Microsoft Store...`.
- **Root cause**: The bare name is not a reliable identity. `command -v python3` *succeeds* on the dead stub, and the cmd.exe that dispatches a hook may resolve a **different** interpreter than Git Bash does, so a command that works when tested by hand still fails in a session.
- **Fix**: Always wrap, and bake in an absolute path.
  - `isIncompatible` flags bare `python3`/`python` plugin-root commands **unconditionally** on Windows, so routing through the descriptor normalizes both dispatchers.
  - `resolvePython` (`src/env.mjs`) picks the first of `python3`/`python`/`py` whose **absolute** path actually executes `-c ''`, and `hookEntry` bakes that path into the entry's `exec`. The probe is **location-independent**: it accepts any real Python (Store, conda, python.org, embedded) and rejects only the dead alias, where a `*/WindowsApps/*` heuristic would wrongly disable a legitimate Store install. Resolution happens once at patch time, so hot hooks like `PreToolUse` never pay a second interpreter startup. No working Python at all ⇒ the entry is `{disabled}`, which `run.mjs` honours as a silent exit 0.
  - Only the user-writable plugin cache is written, so no admin rights are needed. An earlier best-effort `python.exe` → `python3.exe` copy was **removed**: it silently failed on non-writable system installs (`C:\ProgramData\miniconda3`, `C:\Program Files\...`) and produced an extensionless `python3` cmd.exe cannot execute. Dispatching through win-hooks was always the real fix.
  - `src/settings.mjs` drops a non-functional interpreter through the same probe (CASE-23). `verify` reports `python3_stub` only when an unwrapped hook uses python and **no** working interpreter exists at all.
- **Issue type**: `python3_stub`

## CASE-10: Bare command extra_args redundancy
- **Symptom**: Hook runs with duplicated arguments.
- **Root cause**: The patcher re-appended the script path the descriptor already carries.
- **Fix**: `trailingArgs` returns only what follows the plugin-root path, and it is the sole source of preserved arguments.
