# Encoding & Line Endings

## CASE-01: UTF-8 BOM in hook files
- **Symptoms**: `JSON Parse error: Unrecognized token ''` (hooks.json) · `﻿:: command not found` (run-hook.cmd) · `﻿#!/bin/bash: No such file or directory` (a plugin's own bash script) · `<<(을)를 지정된 경로를 찾지 못했습니다` / `<< was unexpected at this time` when a polyglot `.cmd` has a BOM — the BOM pushes `:` off line-start so cmd.exe stops treating it as a label, then parses `<<` (bash's heredoc opener) as redirection.
- **Root cause**: Windows editors and PowerShell `Out-File` insert a UTF-8 BOM (`EF BB BF`). JSON parsers, bash shebang parsing, and cmd.exe label detection all choke on the invisible bytes.
- **Fix**: `src/env.mjs` makes this structural — every read strips a BOM, every write emits none. `patchAll` sanitizes `hooks.json` before parsing, and `verify --fix` strips BOMs from `hooks/`, the `_hooks/` dir, **and any file referenced from hooks.json via a plugin-root path**, which catches polyglot wrappers shipped in nonstandard subdirs such as `scripts/`.
- **Issue type**: `bom`

## CASE-02: CRLF line endings in hooks.json
- **Symptom**: Bash `read` includes `\r`, breaking string comparisons; some JSON parsers choke on `\r\n`.
- **Root cause**: `core.autocrlf=true`, or an editor saving CRLF.
- **Fix**: Same structural guarantee as CASE-01 — writes are always LF. `verify --fix` reports and repairs.
- **Issue type**: `json_crlf`

## CASE-03: CRLF in bash scripts breaks execution
- **Symptom**: `bash: ./script: /bin/bash^M: bad interpreter`
- **Root cause**: `core.autocrlf=true` converts LF→CRLF on checkout.
- **Fix**: `.gitattributes` pins `* text=auto eol=lf`, with an explicit entry for the one file that must never be touched (`hooks/run-hook.cmd`).
