# Runtime & Dispatch

## CASE-22: Self-recursive wrapper scripts
- **Symptom**: `python3: SyntaxError` or `node: SyntaxError` — the hook fails on every invocation.
- **Root cause**: A plugin ships a bash script under a `.py`/`.js` name that runs the interpreter on **itself** (`pretooluse.py` is `#!/bin/bash` but calls `python3 pretooluse.py`). The original source was overwritten upstream.
- **Fix**: `verify --fix` overwrites the recursive script with a neutral no-op, and a plugin update restores real functionality. The no-op is a lone `#!/bin/sh` line, because the repair itself was measured to be broken: the old body — a bash shebang followed by `exit 0` — is a syntax error to the very python or node that is invoking the file, so a repaired hook kept failing with the message it was repaired for. `#!/bin/sh` and nothing else exits 0 under python, node, and bash alike, verified against all three.
- **Issue type**: `recursive_wrapper`

## CASE-24: Wrapper execs a bogus interpreter path
- **Symptom**: `bash: /c/Users/<name>/<plugin>/<ver>/bash: No such file or directory` on every invocation. Seen on hooks patched from interpreter-prefixed commands — learning-output-style, explanatory-output-style, ralph-loop, remember.
- **Root cause**: For `bash ${CLAUDE_PLUGIN_ROOT}/hooks-handlers/session-start.sh` the old patcher took the script path with `awk '{print $1}'`, which returns the **interpreter**, producing `exec bash "$PLUGIN_ROOT/bash"`. A second variant used the unbraced quoted form (`bash "$CLAUDE_PLUGIN_ROOT"/hooks/x.sh`); because the scanner emitted JSON-escaped text, the patcher failed to recognize it as a plugin-root path and wrote literal `\"$CLAUDE_PLUGIN_ROOT\"/...` bytes into the wrapper. Neither could be re-flagged afterwards, because the hook already pointed at `run-hook.cmd`.
- **Fix**: `relPath` decodes JSON escapes first and accepts both the braced and unbraced forms, so fresh patches are correct by construction, and the escaped-quote variant cannot recur at all now that a patched hook is a JSON descriptor rather than generated shell text. `brokenEntry` detects the two bad shapes that outlive that change — an `exec` that is a bare interpreter name, and a target that is not on disk — and `verify --fix` re-derives the entry from the pre-patch backup, healing existing installs without a reinstall.
- **Issue type**: `wrapper_broken`

