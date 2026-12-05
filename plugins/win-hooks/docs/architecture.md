# Architecture reference

## Why Node, not bash

**Why Node, not bash.** win-hooks is a JSON transformation program that was first written in a language that cannot parse JSON. Text-matching hook commands with awk and sed caused CASE-05, CASE-16, CASE-19, and CASE-24 — four bugs that cannot exist against a parsed object. It was also structurally slow: a 17s profile was ~300 coreutils forks at 32-36ms each plus 76ms per `node` spawn, so fork cost *was* the runtime and no shell tuning would have helped. Node is already a hard dependency of Claude Code, so it costs the user nothing. Measured: a full repair run went **21s → 0.35s**, the suite ~38s → ~4s.

## State directory

`~/.claude/win-hooks/` (`~/.codex/win-hooks/` for Codex) holds these files:

- `root`: the win-hooks directory of this host's newest real agenv install, or the engine that ran the heal if there is no such install (CASE-11). A heal from a restored root cannot replace a real install in the pointer.
- `stamp` and `seen.json`: the mtime baseline for `--changed-only` and the paths it covers (CASE-26).
- `last-run.log`: the heartbeat.
- `roots.json`: version roots win-hooks has seen in this host's plugin cache and when each was seen installed.
- `retired-roots.json`: first observed removals, kept separately so old sessions pruning `roots.json` do not lose them. A full pass can forget a retired root a week after it was last seen installed and only when no host process could still have loaded it (CASE-36).
- `skills.json`: skill folders the host listed, kept 7 days so a missing folder can be linked to the same skill installed in another skills root (CASE-37).
