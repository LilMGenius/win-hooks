# Runtime & Dispatch

## CASE-22: Self-recursive wrapper scripts
- **Symptom**: `python3: SyntaxError` or `node: SyntaxError` — the hook fails on every invocation.
- **Root cause**: A plugin ships a bash script under a `.py`/`.js` name that runs the interpreter on **itself** (`pretooluse.py` is `#!/bin/bash` but calls `python3 pretooluse.py`). The original source was overwritten upstream.
- **Fix**: `verify --fix` overwrites the recursive script with a neutral no-op, and a plugin update restores real functionality. The no-op is a lone `#!/bin/sh` line, because the repair itself was measured to be broken: the old body — a bash shebang followed by `exit 0` — is a syntax error to the very python or node that is invoking the file, so a repaired hook kept failing with the message it was repaired for. `#!/bin/sh` and nothing else exits 0 under python, node, and bash alike, verified against all three.
- **Issue type**: `recursive_wrapper`

