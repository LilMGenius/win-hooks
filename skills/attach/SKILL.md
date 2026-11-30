---
name: attach
description: "Attach another computer (a second laptop, a spare desktop) so it can take this machine's heavy work, or decide it should be restored from the profile as a working machine instead. Chooses the role, then drives agenv machine bootstrap, serve, specs, register, lanes and detach and hands the person the one line to paste. Not for restoring a profile (load), saving one (save), or reaching a machine the person does not own."
metadata:
  short-description: Attach another computer so it can take work
---

# Attach

A machine that takes work is a runner, and what it may hold is the rule that shapes every step: no sign-in, signing key, token or secret. Work reaches it as a pushed commit and results come back as a receipt, so nothing on it needs trusting.

Run `agenv --help` first. If it fails, the only install route is `../../references/install.md` (relative to this file), and nothing is attached until `agenv --help` exits 0.

1. **Choose the role before touching anything.**
   - *Runner*: the work is heavy (tests, builds, measurements) and needs nothing the person is signed into. This is the default for such work. It is never restored from the profile.
   - *Working machine*: the person will sit at it or run sessions that need their sign-ins. Restore it from the profile with agenv load instead; attaching it as a runner would break the runner's rule the first time something needs a login.
2. **Key.** The person makes a key pair for this one machine (ssh-keygen -t ed25519) and only the public half goes anywhere. Never use their personal or commit-signing key, and never read, print or paste a private key.
3. **One line.** agenv machine serve --key-file <the .pub file> prints a line for the other computer; add --once when the person is at that computer and --open-firewall when this machine's own firewall blocks the port. They open PowerShell as Administrator there and paste it, and that elevation is theirs to give. The other computer must be on the same network; another network is another design, so say so rather than widening --also-allow to a public range.
4. **Name and record.** The person names the machine in their own ssh configuration. agenv machine specs --host <name> reads it, and agenv machine register --host <name> --id <short name> keeps its row in their private register, which stays on their machine and never goes into a repository.
5. **Measure.** agenv machine lanes --host <name> --runner-root <folder> --counts 1,3,6 <worktree> -- <the repository's heavy command> reports how many jobs it carries. Give the figures and the count; a count above the largest measured is a guess.
6. **Close.** agenv machine detach once the other computer has taken the line. It reads back that the server and the firewall rule are gone.

Work then goes through agenv run. Registering a CI runner on it, signing in on it or copying an auth file onto it is a separate decision for the person, never part of attaching.

Report what agenv printed: what the machine is, the line, the lane figures. Never a key.
