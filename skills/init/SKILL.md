---
name: init
description: Set up VibeGhost launchers and reconcile installed tools, service paths, and repository-owned skill links.
metadata:
  short-description: Initialize a VibeGhost environment
---

# Init

Resolve the VibeGhost checkout from `path`, the current repository, or the user's existing environment checkout. Read its `AGENTS.md` and `docs/CONTRACT.md`. Globally installed skills do not include the checkout's scripts or docs.

For a new machine without a saved environment, obtain a VibeGhost checkout first. Use `$load` when the user wants to restore a personal snapshot; `init` configures launchers and reconciles the selected installation.

Install the manifest's Desktop launchers with `pwsh -NoProfile -File <checkout>/scripts/copy-desktop-launchers.ps1 -Shortcut -DryRun`, then remove `-DryRun`. Windows receives hardlinks to the checkout files; macOS/Linux receive executable shell entrypoints. Verify their targets exist. Reinstall after moving the checkout. Installation must not run audio recovery or start a duplicate service.

Run `pwsh -NoProfile -File <checkout>/scripts/maintain.ps1 -Mode Audit`. `-Scope Npm` checks manifest-managed global packages; `-Scope CliProxyApi` checks the publisher release and scheduled action. Report tools outside these scopes as unassessed.

When updates are authorized, run `-Mode Apply` for the selected scope. Source-linked development packages retain their checkout. Apply does not stop live services: compare the active process image to the chosen release and arrange a controlled restart before claiming the running service updated. Keep old releases until the new service has answered through its real entrypoint. Authentication and inference failures are separate from executable and listener health.

On Windows, run `scripts/repair-service.ps1 -Check` after applying; the scheduled launcher reads the persisted user environment. On POSIX, reconcile the actual launchd/systemd/manual startup route and login environment. Activation remains pending until that route is verified.

For repository-owned skills, run `node <checkout>/scripts/link-skills.mjs --source <tracked skill directory>` and then `--apply`. Targets default to `.agents/skills` and `.claude/skills` under the current home; repeated `--target` flags choose other runtimes. Add `--link-mode junction` when the checkout stays put: it links the directory, so additions, deletions and inode replacement arrive without a rerun, and it preserves any existing install under `skill-link-backups.local` with a count of differing files. Content conflicts require review of the source and installed files; never pick a winner by timestamp. A failed cross-device hardlink remains a failure until an explicitly chosen link policy is used. Under the default `hardlink` mode, rerun the audit after Git checkout or atomic editor saves because those operations can replace the source inode.

Run repository verification, review the manifest diff for secrets and unrelated changes, then commit and push only to the authorized repository. Report installed version, resolved command, startup target, running process and measured service response separately.
