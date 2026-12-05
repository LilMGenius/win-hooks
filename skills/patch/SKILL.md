---
name: patch
description: |
  Diagnoses and fixes Claude Code / Codex plugin hook failures on Windows.
  Use this skill when:
  - a hook fails at SessionStart, UserPromptSubmit, PostToolUse, Stop, or any other event ("hook error", "훅 에러")
  - "Hook load failed", "JSON Parse error", or "Unrecognized token" appears while hooks load
  - the user asks to fix or patch hooks ("fix hooks", "훅 수정", "플러그인 호환성")
  - plugins were just installed or updated on Windows
  Do NOT use on macOS or Linux, where hooks work natively.
argument-hint: Optional host to check (claude or codex; omit for both)
allowed-tools: ["Bash", "Read"]
---

# Patch Windows Plugin Hooks

Nearly every Windows hook failure has one of two causes: a `.sh` script cmd.exe
cannot run, or a bare Unix command or interpreter that is not resolvable when
the hook launches. One command fixes both. The tables below only name what is
being seen; find the CASE-NN root-cause write-ups in the
[case catalogue](../../plugins/win-hooks/AGENTS.md#known-edge-cases--scenarios).

## Recognizing the error

| Symptom | Cause | CASE |
|---|---|---|
| `JSON Parse error: Unrecognized token ''` · `﻿:: command not found` · `﻿#!/bin/bash: No such file or directory` · `<<(을)를 지정된 경로를 찾지 못했습니다` (mojibake `<<��(��) ...`) | UTF-8 BOM in a hooks.json, a hook script, or the polyglot `.cmd` | CASE-01 |
| `Hook load failed: JSON Parse error` | BOM, CRLF, or otherwise invalid hooks.json | CASE-01/02/05 |
| `SyntaxError` from python3/node on a `.py`/`.js` hook file | a bash script named `.py`/`.js` calling the interpreter on itself | CASE-22 |
| `No such file or directory` for a hook command | a `.sh` script or bare command cmd.exe cannot run | CASE-07/08 |
| `MODULE_NOT_FOUND` in a Node hook | a backslash `C:\...` path mangled in settings.json | CASE-20 |
| `'node' is not recognized...` / `'node'은(는) 내부 또는 외부 명령...` (mojibake `'node'��...`) | a bare interpreter in settings.json not on cmd.exe's PATH | CASE-23 |
| `bash: .../<interpreter>: No such file or directory` | a hook entry whose target is the interpreter name instead of the script | CASE-24 |
| `Python was not found; run without arguments to install from the Microsoft Store` | bare `python3` resolving to the Store alias stub | CASE-09 |
| `hook exited with code 1` on every hook of one plugin in an open Codex session, from the moment another Codex process started | that process upgraded the plugin and deleted the version directory the session loaded | CASE-35 |
| win-hooks' own SessionStart and UserPromptSubmit hooks fail in every session opened before an upgrade, while `patch` from the new version prints `healthy` | the upgrade removed the loaded version directory whole, leaving no name to relink (fixed: `patch` now lists it as `missing root` and restores it) | CASE-36 |
| `Hook failed` with `os error 2` right after a Codex plugin update | the loaded bundle vanished before Codex verified it. Install the [cache watcher](../../plugins/win-hooks/README.md#keep-loaded-plugin-paths-available-across-updates) once to preserve loaded bundles and repair deleted roots without a hook trigger | CASE-40 |
| `hook exited with code 1` on every prompt from a hook in `~/.codex/hooks.json` (or a `[[hooks.*.hooks]]` table in `config.toml`) whose command starts with a quoted path such as `"C:/Program Files/nodejs/node.exe" "...mjs"` | Codex runs it through the PowerShell session shell, which cannot start a program from a quoted path (`ParserError`); `patch` lists it as `quoted_command`, rewrites hooks.json's Windows command, and the person trusts the file again in `/hooks` | CASE-31 |
| an open session reports `SKILL.md: failed to read file (os error 2)` for a skill under `~/.agents/skills` or `~/.claude/skills` after a skill install | the installer deleted and rewrote the skill folder, or removed it from one skills root while it stays installed in another (fixed: `patch` lists it as `missing skill` and links it to the other install) | CASE-37 |
| `patch` restores the same newer version of another plugin (`missing root visualize/1.0.109`) on every run, and Codex logs `failed to load plugin: missing or invalid plugin.json` for it | the plugin's catalogue moved it back to an older version, Codex loads the highest version directory, and a restore of links held no manifest (fixed: a recorded root above the install is restored as a real copy of the installed version, manifest included; a links-only one no record names is `shadowing root` and removed) | CASE-36 |
| win-hooks' own hooks fail with `plugin root is not a directory` or `hook exited with code 1` in sessions opened before the installed version number went down (1.18.0 to 0.96.6), or before the plugin moved from `show-me-the-env@show-me-the-env` into `agenv@show-me-the-env` | the root those sessions run from ranks above the install, or belongs to the earlier plugin name; a junction made in its place, or inside it, is refused by Codex (fixed: `patch` restores it as a real copy either way) | CASE-36, CASE-38, CASE-39 |
| `unsupported plugin entry type: ...\<version>\bin` or `plugin root is not a directory` for a version folder a session runs from | the folder, or an entry in it, is a junction, and Codex refuses any reparse point in a plugin root (fixed: `patch` lists it as `emptied root` and replaces it with a real copy) | CASE-39 |

The two CP949-garbled errors look alike but are not: `<<(을)를 지정된 경로...` is a
BOM-corrupted polyglot `.cmd` (CASE-01), `'node'...내부 또는 외부 명령` is a bare
interpreter in settings.json (CASE-23).

## Run it

Confirm the platform is `win32` first; on macOS and Linux there is nothing to
repair and this skill does not apply.

Use the plugin that supplied this skill. Set `skill_file` to the absolute path
of the `SKILL.md` you just read, then run:

```bash
node "$(dirname -- "$skill_file")/../../bin/agenv.mjs" win-hooks patch $ARGUMENTS
```

`$ARGUMENTS` is optionally `claude` or `codex`; with neither, both are done. This
works in a marketplace cache with no `node_modules`. If the selected cache
version has already disappeared or this skill was linked by itself, run
`npx show-me-the-env win-hooks patch` via the package in
[the install reference](../../references/install.md).

The command reports what it found, repairs whatever is not healthy, and
re-reports to prove the result. Running it again on a healthy host changes
nothing.

## Read the output

Each host section lists how many hook files were scanned, then one line per
problem. A section headed `after repair` is the proof pass; `healthy` means
there is nothing left to do. The line prefixes are a closed vocabulary:

| Line prefix | Meaning |
|---|---|
| `incompatible` | A hook that needs patching but has not been patched yet |
| `bom` | A UTF-8 BOM in a hook file (breaks JSON, shebangs, and cmd.exe) |
| `json_crlf` | CRLF line endings in hooks.json |
| `json_invalid` | hooks.json is not parseable |
| `wrapper_missing` | A patched hook has no entry in the hook map |
| `wrapper_broken` | A hook entry names a target that cannot run |
| `wrapper_orphan` | A file in the hook directory that nothing dispatches |
| `cmd_missing` | The dispatcher is missing from the hook directory, or older than the shipped one |
| `recursive_wrapper` | A hook script calls an interpreter on itself and loops |
| `python3_stub` | A python hook with no working interpreter installed |
| `backslash_path` | A settings.json hook command with Windows backslash paths |
| `bare_command` | A settings.json hook command cmd.exe cannot resolve |
| `quoted_command` | A Codex user hook (`~/.codex/hooks.json`, or inline in `config.toml`, which is reported for a hand edit) that opens with a quoted path PowerShell cannot run |

More lines name a plugin version directory, not a hook, and are not issue
types: `missing root` (removed whole while a recorded session may still run from
it, or a junction Codex refuses as a root) and `emptied root` (left empty) block
`healthy` until the repair restores them (CASE-35, CASE-36, CASE-38);
`outdated root` (a restored copy of a version no longer installed) blocks it until
the repair copies the installed one again; `shadowing root` (empty or links only,
ranked above the installed version, named by no record, so Codex loads it
instead) and `lapsed root` (past the grace period with no potential session
holders) block it until the repair removes them (CASE-36); `restored root` is one already
a real copy of the installed version, listed beside `healthy` for the
sessions still running from it. `missing skill`, `emptied skill` and `dangling skill` name a skill folder an open session listed and can no longer read, while the same skill is installed in another skills root; each blocks `healthy` until the repair links it there (CASE-37).

The `last runs` block is the heartbeat: one line per run with its duration and
how many plugins were scanned and patched. It does not prove the hook ran, since
a hand-run repair writes the same line. win-hooks heals at every SessionStart,
announcing the result in one line so a clean run is distinguishable from a hook
that never fired (CASE-32). It heals again silently on the next prompt after a
plugin's hooks change (CASE-26). No lines at all means it never dispatched -
usually the plugin is disabled or Node is not on PATH. On Codex there is one
more cause: an upgrade changes the hook manifest, which invalidates the trust
hash Codex recorded for it, and an untrusted hook is skipped with no message at
all (CASE-33). Running `patch` by hand still repairs everything; re-trusting
the hook is the user's call, never win-hooks'.

## Report back

Summarize as a table: `Plugin | Issue | Detail`. A repair lands on disk, but the
running session has already cached its hook config - tell the user to run
`/reload-plugins`, or it applies in the next session (CASE-13).
When the report names a Codex user hooks file to trust again, tell the user to
open `/hooks` and trust it; until then Codex skips that file's hooks without a
word, and granting trust is the user's call, never win-hooks' (CASE-33).

## Troubleshooting

- **Codex shows only `hook exited with code N`:** Codex hides the hook's stderr, and the code depends on the session shell (a missing script is exit 1 under `pwsh -Command`, -196608 under `cmd /C`). Replay the hook's `commandWindows` from its `hooks/*.json` under `pwsh -Command`, with `${PLUGIN_ROOT}` replaced by the version directory the session loaded, and read the stderr there. A path into an emptied or missing version directory is CASE-35.
- **Still failing after a repair:** read the plugin's `_hooks/hooks.map.json` and
  run `claude --debug hooks`. If the entry runs a shell script, confirm Git Bash
  at `C:\Program Files\Git\bin\bash.exe`, or set `WH_BASH_EXE` for a
  non-standard install.
- **Only the Microsoft Store python3 stub is installed:** install a real Python
  from [python.org](https://www.python.org/) and restart.
- **A plugin update reverted a repair:** expected. win-hooks re-patches on the
  next prompt; `/reload-plugins` applies it (CASE-13/26).
