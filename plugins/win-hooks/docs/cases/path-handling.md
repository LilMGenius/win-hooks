# Path Handling

## CASE-20: Backslash paths in settings.json hooks
- **Symptom**: `Cannot find module 'C:\Users\<name>\Users<name>.configainc...'` — backslashes eaten, path mangled. (Initially misdiagnosed as a plugin bug — old CASE-18.)
- **Root cause**: A `settings.json` hook command contains a `C:\...` path whose backslashes are consumed as escape characters at dispatch.
- **Fix**: `src/settings.mjs` rewrites drive-letter paths to forward slashes, which survive both dispatchers.
- **Issue type**: `backslash_path`

## CASE-19: Double-slash in CLAUDE_PLUGIN_ROOT
- **Symptom**: Paths like `C://Users//<name>//...`
- **Root cause**: awk `gsub(/\\\\/, "/")` matched a single backslash because of regex double-escaping — a text-substitution bug.
- **Fix**: Structurally impossible now. Paths are normalized once by `toPosix` and never re-substituted.
