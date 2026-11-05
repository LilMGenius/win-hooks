---
name: load
description: "Bring this machine to the person's own saved agenv profile (new machine, reinstall, catching up after the profile changed elsewhere), including a preview-only look at what loading would change and getting a missing agenv engine in place first. Also use when someone asks to undo or roll back an earlier agenv load. Not for saving this machine into a profile (save), starting one (init), catalog profiles (catalog, adopt, follow) or a health check with no intent to change anything (doctor)."
metadata:
  short-description: Load an agenv profile onto this machine after review
---

# Load

Load makes this machine match a profile folder. The person sees this machine's whole plan first, approves that exact plan, and only then does anything change. Load never writes into the profile.

## 1. Engine

- `agenv --help` exits 0 when the engine is installed. If it fails, follow `../../references/install.md` (the only install reference) and do not run any load until `agenv --help` works.
- Use only a route the person agreed to, built from files or repo access they already have. Never use the npm registry by name, an anonymous clone, a raw or release URL, or an `agenv` binary found elsewhere on disk, and never write your own stand-in.
- Check the supplied file before you install from it. A real npm tarball is gzip data. A tiny file that starts with `<!DOCTYPE` or `<html` is a saved sign-in page.
- If the agreed route fails, stop and report what you tried and why it failed. Then list the other routes from the install reference: a fresh copy of the file, the release-candidate folder (its `install.ps1` or `install.sh` checks every file against `SHA256SUMS`), or the checkout via `gh repo clone` with their own GitHub sign-in. Ask before you try any route they did not agree to.
- Do not stand in for the engine by reading `manifest.json` by hand and calling that a preview. Say plainly that no preview could be produced and that nothing changed.

## 2. Profile

- The profile comes from the person, or else from `AGENV_DATA_ROOT`. If they name a folder, use theirs. If neither exists, ask. Never guess one.
- When the default is set and they mean "my usual profile", just use it. Don't ask, and don't add doubts about whether it is the right folder.
- The application's own checkout is never a profile, even when it sits in the working folder. You can tell it apart because its `manifest.json` has `command`, `dataRootVariable` and `profileLayout`. A profile's `manifest.json` has `files`, `dirs` and `tools`.
- In your reply, name the resolved absolute path of the profile, not just the variable, and say where it came from.
- Don't pull, edit or commit the profile. If it is a git checkout, you may read its current commit.

## 3. Preview

Run `agenv load --data-root <dir> --json`. It changes nothing. Exit 3 means there is a plan to approve. Exit 0 with status `satisfied` and no actions means the machine already matches: say that nothing needed to change and that nothing changed, and stop. Exit 2 means invalid input, for example `no profile manifest.json in data root`.

How to read each action:

- `operation` and `target`: an install, update or configure of a tool, or `configure <repo path>` for a file. A prerequisite that a selected tool needs, such as node, shows up as its own install action.
- `requires: none`: a file write in the home.
- `requires: consent`: the action asks for more than writing in the home, typically network access, plus PATH changes, elevation or a service depending on the install route. Approving the digest grants these.
- `requires: blocked`: the action carries `blocked.status`, `code` and `reason`, for example a missing manager, a copy another installer owns, or a version that isn't pinned or isn't offered.
- `requires: unsupported`: the platform doesn't support the action.
- Nothing runs for a blocked or unsupported action. They still count as failures in the final exit code.
- The plan doesn't show where a file lands, or whether it creates a file or replaces one. Look up the action's `repo` in the profile's `manifest.json` to find its `live` path (`{HOME}` is the home folder). Then check whether that file exists.
- For a file that will be replaced, tell the person what they would lose: local sections, keys or servers that the profile copy lacks. Compare structure or hashes. Never print credential values, and don't `cat` files that may hold tokens.
- `secrets/` entries are left out unless `--include-secrets` is given, and that flag changes the plan and its digest. Use it only if the person explicitly asks. Tokens written inside ordinary config files are not covered by this exclusion.

Show the person the whole plan in plain words:

- every file write, marked new or replacing, with its live path
- every tool install or update with its pinned version, and each prerequisite
- which actions need consent, and for what
- every blocked or unsupported item with its reason
- the digest

If they only wanted a preview, or they decline, stop there and tell them nothing was changed.

## 4. Apply

- Apply only after they accept that plan. Run `agenv load --data-root <dir> --approve <digest> --json` with the same `--data-root`, and the same `--include-secrets` and `--state-root` if the preview used them. The line the engine prints ("to apply this plan run: agenv load --data-root ... --approve <digest>") and the `next` array in `--json` repeat the preview's `--data-root`, `--state-root`, `--include-secrets` and `--jobs`.
- Approval covers the whole plan. Load has no per-item choice: `--select` belongs to init and save. If they want an item left out, the options are declining, or changing the profile themselves (a save or edit, which is a separate act).
- If the apply answers exit 3 with "approval does not name this plan; to apply the current plan run: ... --approve <new digest>", the machine or the profile changed and nothing was written. Preview again, show the new plan, and get a new yes. Never pass the new digest on your own.
- Apply right after approval. A settings file whose owning tool is installed or updated in the same load is written without the changed-since-plan check, so local edits made after the preview would be replaced. If the person mentions editing files since the preview, preview again first.
- Keep the default `--jobs 1` unless they ask for more (the range is 1 to 16).
- Never work around a blocked item by installing tools, managers or prerequisites yourself. Never "fix" a conflict by overwriting the file.

## 5. Report

Go through `results` one by one:

- `changed` or `satisfied`: done.
- `conflict`: the file changed after the plan and was kept as it was.
- `failed`: give the summary. An action that depends on a failed one also fails.
- `unsupported`: give the reason. For an unpinned tool, the person has to pin a version in the profile.
- `needs-auth`: give the reason; the person has to sign in or act themselves.
- `cancelled`: the action never started.

Exit codes: 0 all done, 4 conflict, 5 a step failed, 130 cancelled. Partial success is reported as partial and never as success. After a failure or cancellation, a fresh preview shows what is left, and any retry needs a new approval.

Then check with read-only commands against the same profile:

- `agenv load --data-root <dir>` should now say nothing to load. Otherwise it lists what is still missing.
- `agenv doctor --data-root <dir>` reports the tools. "no tools selected" there only means the profile lists no tools.
- `agenv doctor --data-root <dir> --readiness` asks the installed agent CLIs about sign-in without reading any credential.

Signing in to each provider is the person's own step. Never read, copy or enter credentials for them.

Replaced files are recoverable. Each one has a copy under the state root, as described next.

## Undo requests

- No rollback or undo command exists, and the window's History view is read-only. Say so first. Don't present a hand restore, a reverse load or a profile edit as "rolling back".
- The state root is `--state-root`, else `AGENV_STATE_ROOT`. Otherwise it is `%LOCALAPPDATA%\show-me-the-env` on Windows, or `$XDG_STATE_HOME/show-me-the-env` or `~/.local/state/show-me-the-env` elsewhere.
- In `journal/operations.jsonl`, each `intent` line of a run (`runId`) gives:
  - `file`: the live file
  - `before`: the sha256 of the old content. `null` means the load created the file, so undoing it means deleting the file, and no copy exists.
  - `after`: what agenv wrote
  - `copy`: the saved original, under `rollback/<runId>/`
- Confirm with hashes, not by printing the contents: compare the copy against `before`, and the current file against `after`. If the current file differs from `after`, it was edited since.
- Tell the person exactly which files the load changed, where each original copy is, and how to restore it. Offer to copy it back for them. Do it only if they confirm, and never move, delete or add anything inside the state root.
- Warn that the next load will replace the file again unless the profile changes. Changing it means a save, which is a separate decision, and a save refuses files carrying tokens, so inline credentials would have to move out first.
