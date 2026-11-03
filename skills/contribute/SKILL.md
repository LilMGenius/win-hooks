---
name: contribute
description: "Turn something agenv could not do into a redacted issue or pull request draft for the repository that owns it, routing local misconfiguration to agenv doctor, and send it only after the person approves the exact preview."
metadata:
  short-description: Draft an agenv capability contribution
---

# Contribute

Check for the engine with genv --help; if it fails, follow references/install.md in the agenv package. Use this when agenv reported something it cannot install, configure or detect, or when you changed an adapter and want it upstream.

1. Run `agenv doctor` first. A problem that is a setting on this machine (a PATH entry, a missing sign-in, an orphaned installer) is fixed there and never becomes a report.
2. For a gap or a change, run `agenv contribute --adapter <id> --os <os> --operation <op> --kind gap|adapter-change`, adding `--receipt <path>` for each QA receipt and `--revision <commit>` for the commit you tested. agenv picks the owner, refuses an unknown owner and a duplicate key, redacts the evidence and prints the draft with its preview digest. Nothing is sent.
3. Show the person the printed draft. Only they decide to send it: `agenv contribute --send <draft id> --approve <preview>`, with `--head <branch>` for a pull request draft from a branch they pushed. A changed draft has a new preview and needs a new approval.
4. To drop it, run `agenv contribute --withdraw <draft id>`; a withdrawn draft is never sent, even on retry.

Never paste a journal, a config file or a token into a draft by hand.
