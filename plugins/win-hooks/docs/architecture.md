# Architecture reference

## Why Node, not bash

**Why Node, not bash.** win-hooks is a JSON transformation program that was first written in a language that cannot parse JSON. Text-matching hook commands with awk and sed caused CASE-05, CASE-16, CASE-19, and CASE-24 — four bugs that cannot exist against a parsed object. It was also structurally slow: a 17s profile was ~300 coreutils forks at 32-36ms each plus 76ms per `node` spawn, so fork cost *was* the runtime and no shell tuning would have helped. Node is already a hard dependency of Claude Code, so it costs the user nothing. Measured: a full repair run went **21s → 0.35s**, the suite ~38s → ~4s.

## State directory

`~/.claude/win-hooks/` (`~/.codex/win-hooks/` for Codex) holds six files: `root` (this install's path, so the command and skill can locate win-hooks — CASE-11), `stamp` (the mtime baseline for `--changed-only`), `seen.json` (the paths that baseline covers — CASE-26), `last-run.log` (the heartbeat), and `roots.json` (each version root of win-hooks in that host's plugin cache a heal ran from, with the time of the last one, kept 7 days so a root an upgrade removes can be restored — CASE-36), and `skills.json` (each skill folder the host lists, with the time of the last heal that saw it, kept 7 days so a folder an installer removes can be linked to the same skill installed in another skills root — CASE-37).
