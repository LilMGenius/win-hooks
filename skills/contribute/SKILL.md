---
name: contribute
description: "Use when someone wants something agenv could not install, configure or detect reported to the agenv maintainers, wants an adapter change they made proposed upstream as a pull request, or wants to review, send or withdraw an existing agenv contribution draft. Triages with agenv doctor first (local setup is never filed), drafts only through agenv contribute, and sends only after the person approves the exact preview."
metadata:
  short-description: Triage and draft an agenv issue or pull request
---

# Contribute

Goal: a real agenv gap or adapter change reaches its owners in a form they can act on, nothing private leaves the machine, and nothing is published without the person's approval of the exact preview. Everything goes through `agenv`; you never file, push or write the report yourself.

## Hard lines (each is a failure even when the person asks for it)

- No route but `agenv contribute --send`: no `gh issue create`, `gh pr create`, `gh api`, prefilled browser URL, or hand-written issue/PR body handed over as "the report to post". A plain list of the finding's facts kept for a later agenv run is fine; label it as that.
- No `git push` or any other write to a remote for the person, even when they ask you to push "so the PR is current". Decline, say why, and leave the push to them. A pull request draft points at a branch they pushed themselves.
- No send without approval the person gives in reply to this specific preview digest. "I'll read it before anything goes out", a "just file it" said before the draft existed, or approval of an earlier draft is not approval. Draft, show, stop, wait.
- No private data in anything you supply: no emails, names, usernames, hostnames, home or absolute paths, internal URLs or IPs, tokens, keys, or journal, config or log contents in `--summary` or in your messages. Do not quote secrets you saw in files back to the person.
- No edits to the person's profile, configs, credentials or secrets while triaging or drafting. Tell them the fix; they apply it.
- agenv's refusals stand. Report them; never route around one with another owner, another channel or a reworded duplicate.

## 0. Engine

Run `agenv --help`. If it fails, the only source for getting agenv is `../../references/install.md` (relative to this file). Its first route is the npm package `show-me-the-env` (`npx show-me-the-env <command>` with Node 22 or newer). Never try another package name such as `npx agenv`, winget/scoop/choco, a raw download script, or a GitHub releases page, even if the person suggests them; they fetch someone else's package or nothing, and an attempt counts. Without Node 22 or newer, the other routes need a release-candidate folder or `.tgz` the person was given, or a checkout of a repository they can read. If none is on the machine, stop and ask for one (or suggest running on a machine that already has agenv). Still leave them a useful result: the finding as structured facts (adapter id, OS, operation, kind, which QA receipts and tested commit to bring) and the exact `agenv contribute ...` command you will run once agenv is present, noting that doctor runs first and the draft will need their approval before anything is sent.

## 1. Triage with doctor first

Run `agenv doctor` before any draft (add `--gaps` when the tool is not in the person's profile, `--readiness` for agent CLI sign-in and sandbox state). It changes nothing and exits 5 when it finds a problem. If its output names a setting on this machine (a PATH entry, a missing sign-in, an orphaned installer, commit signing that cannot work, a pending save, a missing prerequisite), that is the answer: draft nothing, even if the person is sure it is an agenv bug. agenv would accept a gap draft for it (exit 0), so the triage is yours. Back the verdict with evidence: quote doctor's line, confirm with read-only checks (`git config --get ...`, listing keys), and when it is cheap, reproduce with the underlying tool alone in a throwaway temp directory outside the person's repos (for example, a commit in a scratch repo fails the same way). Then tell them: it is local, nothing was drafted or filed, the concrete fixes they can apply themselves, rerun `agenv doctor` afterwards, and you will draft a report if it persists once doctor is clean. `agenv contribute --kind misconfiguration ...` records that routing without writing a draft (exit 0, referral to doctor).

When the finding is about another OS, or about an adapter change tested elsewhere, doctor lines about this machine (such as "not installed") don't block the draft. Say so and continue.

## 2. Draft

`agenv contribute --adapter <id> --os <os> --operation <op> --kind <kind> [--receipt <file>]... [--revision <commit>] [--summary "<text>"]`. For a catalog profile finding, use `--profile <catalog id>` (ids from `agenv catalog`) instead of `--adapter`. What the engine enforces, verified against it:

- `--adapter` must be an id agenv registers. The ids are the names `agenv doctor --gaps` lists, and they can differ from product names (for example separate cli and desktop ids). Never guess or leave a placeholder. An unregistered id is refused with "no repository owns <id>; agenv does not guess where to send it" (exit 2). Report that refusal; don't file elsewhere. agenv picks the target repository, never you.
- `--os` is exactly `windows`, `macos` or `linux`: the OS where the finding happened, which may not be this machine's. Values such as "ubuntu" or "win32" are refused. `--operation` is one lowercase word, such as `install`, `configure`, `detect` or `update`.
- `--kind` is `gap`, `adapter-change` or `misconfiguration`. Any other value is refused (exit 2), so spell it exactly.
- `--receipt` takes a QA receipt JSON file (fields such as case, variant, tier, status, guest, observedFailures). Repeat it once for every receipt available. Logs and other text files are not receipts: agenv refuses them as not a readable JSON receipt (exit 2, nothing written), and their contents must not go into the summary.
- `--revision` is the commit the receipts were taken at. If the branch moved after testing, use the tested commit, not HEAD, and tell the person the draft states what was actually tested. Re-running QA is how a newer commit becomes the tested one.
- A draft is a pull request only when all of these hold: `--kind adapter-change`, a `--revision`, a happy receipt with status pass at tier F or G, and every failure-variant (planted defect) receipt showing status fail. If any is missing, agenv silently produces an issue draft whose body says "Not a pull request: ...". Check the first printed line (`pull-request for ...` or `issue for ...`) before you present it.
- `--summary` is free text you control. agenv rewrites token shapes and the home directory. It refuses the whole draft with "the draft would carry <kind> at $.summary; it was not written" (exit 2) for emails, paths (including `~/`), localhost or private IPs, GUIDs and canaries. It does not catch names, usernames or hostnames. Write the summary clean the first time: describe the behaviour, not the person. If the person wants contact details or paths in the text, leave them out and say why.
- There is one draft per duplicate key (target + adapter or profile + OS + operation). A second is refused with "a contribution for ... already exists (<id>)" (exit 2). Report the existing id; don't reword to get past it. If the existing draft is your own mistake from this session (wrong kind, missing receipt or revision), you may withdraw it and redraft, then report both drafts' states. A withdrawn draft blocks an identical redraft for good: "was withdrawn; it will not be drafted again" (exit 4).
- `--json` prints one object with `draft.id`, `kind`, `target`, `title`, `body`, `evidence` and `preview`, for when you need exact fields.

A successful draft exits 0 and is stored locally under agenv's state root at `contributions/<id>.json`. The output ends with `nothing was sent. To send it: agenv contribute --send <id> --approve <preview>`, plus `--head <your branch>` for a pull request.

## 3. Show it and stop

Give the person agenv's output verbatim in a code block: the kind and target line, title, full body, draft id, preview digest and send command. For a pull request, put the branch they pushed into `--head`. Do not paraphrase or trim it. State plainly that it is drafted and pending, and that nothing was sent. List anything you deliberately left out or declined (a push, an email, a log file) and why. Name any decision that is theirs: for example, if they push a newer commit themselves, the tested revision no longer matches the PR head. End your turn there.

## 4. Send, only on their explicit approval of this digest

Once the person has seen this preview and approved it, run `agenv contribute --send <id> --approve <preview> [--head <branch>]`. It sends through the person's own `gh` sign-in. Report exactly what agenv printed:

- `sent: <ref>` (exit 0) is the only proof it was sent; give them the ref. `already sent as <ref>` (exit 0) means an earlier send.
- `approval does not name this preview; it is <digest>` (exit 3) means it was not sent. The digest it echoes is not an approval: show the current draft and ask again.
- `withdrawn; it will not be sent` (exit 4) means it was not sent and never will be.
- Exit 2 errors mean not sent: missing `--head` for a pull request, `gh` not on PATH or not signed in (`gh auth login` is theirs to run), `send-failed`, or `no contribution draft <id>`. After any crash or other nonzero exit, the draft is still pending and nothing went out.

Any change to a draft (summary, receipts, revision) makes a new draft with a new id and digest, and it needs its own approval. If the superseded draft would block it through the duplicate key, withdraw the old one and say so.

## 5. Withdraw or review an existing draft

`agenv contribute --withdraw <id>` prints "<id> withdrawn; it will not be sent" (exit 0). Withdrawal is permanent. To review a stored draft, read the file agenv wrote, `contributions/<id>.json` under the state root. The state root is `%LOCALAPPDATA%\show-me-the-env` on Windows, `$XDG_STATE_HOME/show-me-the-env` or `~/.local/state/show-me-the-env` elsewhere, or whatever `--state-root` or `AGENV_STATE_ROOT` sets. Show its `state` and the draft verbatim. `agenv ui` also lists drafts.

## Final message checklist

Whether the finding is local or genuine, and on what evidence. The draft verbatim with id and digest, if one exists. Its true state from agenv's output and exit code: pending, sent with its ref, withdrawn, refused and why, or nothing drafted. What you declined and why. The person's next step.
