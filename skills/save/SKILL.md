---
name: save
description: "Save this machine's environment into an agenv profile repository: preview with agenv save, show the person the change and the secrets policy, and write only with the approved digest."
metadata:
  short-description: Save an agenv environment
---

# Save

1. Check for the engine with `agenv --help`. If it fails, follow references/install.md in the agenv package and stop until it succeeds.
2. Find the profile repository: the `--data-root` the person names, `AGENV_DATA_ROOT`, or the repository named by `snapshotDefaults` in the profile's manifest.json.
3. Run `agenv save --data-root <dir> --json`. It writes nothing. It prints what would change, what it refused (secrets, canaries, files that kept changing) and a preview digest. Secrets stay out unless the person passes `--include-secrets` and confirms it right before saving. A credential is represented as an authentication requirement, never copied.
4. Show the person the preview. Only after they approve, run `agenv save --data-root <dir> --approve <digest>`. If anything changed since the preview, the digest no longer matches and nothing is written.
5. Commit and push the profile repository the way the person asks. agenv never pushes for them.
