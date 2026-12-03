# Path Handling

## CASE-20: Backslash paths in settings.json hooks
- **Symptom**: `Cannot find module 'C:\Users\<name>\Users<name>.configainc...'` — backslashes eaten, path mangled. (Initially misdiagnosed as a plugin bug — old CASE-18.)
- **Root cause**: A `settings.json` hook command contains a `C:\...` path whose backslashes are consumed as escape characters at dispatch.
- **Fix**: `src/settings.mjs` rewrites drive-letter paths to forward slashes, which survive both dispatchers.
- **Issue type**: `backslash_path`

## CASE-23: Bare interpreter commands in settings.json hooks
- **Symptom**: `'node' is not recognized as an internal or external command` (CP949-garbled as `'node'��(��) ���� �Ǵ� �ܺ� ����...`) when a hook command is `node <script>` or `python <script>`. **Do not confuse** with the `<<` redirection error — that is CASE-01.
- **Root cause**: Claude Code dispatches `settings.json` hooks through cmd.exe, whose PATH need not match Git Bash's, so a bare `node` / `python` / `python3` / `npx` / `npm` fails to resolve even though the binary exists.
- **Fix**: `src/settings.mjs` rewrites the leading bare name to a quoted absolute path from `resolveInterpreter`. For `python`/`python3` the CASE-09 functional probe applies, so the command is never rewritten to a still-dead Store stub — `python3` then falls through to the real `python`.
- **Issue type**: `bare_command`

## CASE-19: Double-slash in CLAUDE_PLUGIN_ROOT
- **Symptom**: Paths like `C://Users//<name>//...`
- **Root cause**: awk `gsub(/\\\\/, "/")` matched a single backslash because of regex double-escaping — a text-substitution bug.
- **Fix**: Structurally impossible now. Paths are normalized once by `toPosix` and never re-substituted.
