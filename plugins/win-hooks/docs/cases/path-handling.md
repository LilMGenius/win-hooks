# Path Handling

## CASE-19: Double-slash in CLAUDE_PLUGIN_ROOT
- **Symptom**: Paths like `C://Users//<name>//...`
- **Root cause**: awk `gsub(/\\\\/, "/")` matched a single backslash because of regex double-escaping — a text-substitution bug.
- **Fix**: Structurally impossible now. Paths are normalized once by `toPosix` and never re-substituted.
