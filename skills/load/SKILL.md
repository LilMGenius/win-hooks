---
name: load
description: "Bring this machine to an agenv profile: preview the plan with agenv load, show its actions and permissions, and apply only the approved digest, then verify with agenv doctor."
metadata:
  short-description: Load an agenv environment
---

# Load

1. Check for the engine with `agenv --help`. If it fails, follow references/install.md in the agenv package and stop until it succeeds.
2. Find the profile: `--data-root <dir>`, `AGENV_DATA_ROOT`, or a catalog profile through `agenv adopt --profile <id>`.
3. Run `agenv load --data-root <dir> --json`. It changes nothing. It prints each planned action: a file to write, a tool to install, update or configure, and each prerequisite a selected tool needs. It also prints the permissions those actions ask for. A blocked action carries its reason, for example a missing manager, a copy another installer owns, or an unsupported platform.
4. Show the person the plan. Only after they approve, run `agenv load --data-root <dir> --approve <digest>`. A file that changed since the plan is a conflict and is kept as it is. Every write keeps a rollback copy.
5. Run `agenv doctor` afterwards. Sign-in stays the person's own step with each provider. `agenv doctor --readiness` reports it without reading any credential.
