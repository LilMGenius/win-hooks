---
name: save
description: Save intentional environment changes to a versioned VibeGhost repository.
metadata:
  short-description: Save a VibeGhost environment
---

# Save

Capture intentional configuration changes in a VibeGhost checkout, verify them, then commit and push to the selected personal repository.

## Parameters and defaults

Accept optional `repo`, `path`, `visibility`, `message`, and `include-secrets` parameters in the user's wording.

- `repo`: GitHub `OWNER/NAME` or URL. Default: an existing checkout's `origin`; otherwise the repository named by `manifest.json > snapshotDefaults`.
- `path`: local environment checkout. Default: the current VibeGhost checkout; otherwise the path named by `manifest.json > snapshotDefaults`.
- `visibility`: repository visibility when creating a remote; default from `manifest.json > snapshotDefaults`.
- `message`: commit message. Default: `chore(snapshot): sync environment`.
- `include-secrets`: default from `manifest.json > snapshotDefaults`; `false` skips secrets, while omitted or `true` still requires confirmation immediately before saving.

## Repository flow

Read `docs/CONTRACT.md` in the resolved checkout for snapshot boundaries. Globally installed skills do not include the checkout's scripts or docs.

1. Honor explicit `repo` and `path` first. Otherwise use the current VibeGhost checkout and its existing `origin`; use `manifest.json > snapshotDefaults` only when no checkout is available. Do not create a second checkout or remote merely because the fallback names `.agenv`. Require `gh auth status` before any remote mutation. When creating the fallback repository, use the authenticated owner and fall back to `dotagenv` only if the provider rejects the leading dot.
2. If `path` is an existing VibeGhost checkout, use it. If it is an existing directory with `manifest.json` and `scripts/bootstrap.ps1` but no `.git`, run `git init -b main`. If it is absent, clone the canonical `LilMGenius/show-me-the-env` template into `path`; for a custom `repo`, remove that template's `origin` before creating the new remote. Do not initialize or push an empty directory.
3. If the target remote is missing, create it with `gh repo create OWNER/NAME --private --source PATH --remote origin` by default, or `--public` only when `visibility=public` is explicit. Never replace an existing remote.
4. If `include-secrets` is omitted or `true`, stop before snapshotting and ask: `The snapshot may include authentication or signing secrets and will be committed to <repo>. Include secrets?` Continue only after an explicit yes; an explicit no means run without secrets. If secrets are included, require `visibility=private` or an existing private remote and never create a public repository.
5. Run `scripts/snapshot.ps1` with `-IncludeSecrets` only after that confirmation, inspect the diff, and run `scripts/verify.ps1 -Mode Repo`. The snapshot makes the manifest's inventory lists match this machine, so a version it re-pinned and anything it reports as `REMOVED` belong in the commit; a `missing live` failure means a required tool is gone, which the save resolves by restoring it or removing its manifest entry, never by committing around it.
6. Commit only the verified snapshot with `message`, then push `main` to `origin`.

Require a VibeGhost checkout before creating or pushing a repository. If authentication, ownership, or the target is ambiguous, report the missing input before any remote mutation.
