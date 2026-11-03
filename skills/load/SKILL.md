---
name: load
description: Restore a VibeGhost environment from a versioned personal repository.
metadata:
  short-description: Restore a VibeGhost environment
---

# Load

Restore the current machine from a VibeGhost checkout.

## Parameters

Accept optional `repo`, `path`, and `visibility` parameters in the user's wording.

- `repo`: GitHub `OWNER/NAME` or URL. Default: the repository named by `manifest.json > snapshotDefaults`; an existing checkout's `origin` wins.
- `path`: local checkout. Default: the path named by `manifest.json > snapshotDefaults`.
- `visibility`: only used when a repository must be created; default from `manifest.json > snapshotDefaults`.

Resolve an existing checkout first. If it is missing, clone `repo` into `path`. If the remote repository does not exist, stop and direct the user to `$save`; `load` must not invent an environment source.

Read `docs/CONTRACT.md` in that checkout before restoring. Globally installed skills do not include the checkout's scripts or docs.

Run the dry run first:

- Windows: `pwsh -NoProfile -File .\scripts\bootstrap.ps1 -DryRun`
- macOS/Linux: `./scripts/bootstrap.sh -DryRun`

Review the plan, then remove `-DryRun`. Verify with `pwsh -NoProfile -File ./scripts/verify.ps1 -Mode Live`.
