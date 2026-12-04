# Win-Hooks

## Work Principles

**Automated self-healing, not one-off fixes.** When a Windows bug is reported, never fix it on the machine — pattern-match the error, encode the detection in `src/rules.mjs` or `src/verify.mjs`, and make the repair automatic. The fix has to reach every user's next session unattended.

**Codex and Claude hook surfaces differ.** Claude repair rewrites the hook `command` in place; Codex repair preserves `command` and adds `commandWindows`, because Codex has a first-class Windows hook field and the portable command must keep working on macOS and Linux. That difference lives in `src/hosts.mjs` and nowhere else — scanning, descriptor generation, and verification are shared.

**A sentence a user reads lives in one place.** `package.json` holds the version, the one-liner (`description`), the paragraph an agent reads (`longDescription`), and the keywords; every manifest field and the README's bold line are copies that `scripts/sync-manifests.mjs` writes and CI rejects drift on. The one-liner is what a human skims in a plugin list, the paragraph is what a model reads to decide whether win-hooks applies. Claude's manifest has only `description`, so it gets the paragraph and its marketplace card carries the one-liner. A `description` labelling something *other* than the product — `hooks/*.json` naming their own hook — is not a copy and stays as it is.

**One root cause = one issue type.** Extend an existing check for a variant instead of adding a new one; fold an overlapping new CASE into the existing one, and merge a single-CASE section into a neighbor. **CASE-NN are stable discovery-order IDs** — append at the next free number and never renumber, because SKILL.md and git reference them.

### Before committing

1. [**CASE catalogue**](#known-edge-cases--scenarios) — new edge case → add a CASE-NN entry.
2. **README.md** — user-visible behavior changed.
3. **[skills/patch/SKILL.md](../../skills/patch/SKILL.md)** at the repository root — new symptom, issue type, or CLI surface change.
4. **src/verify.mjs** — new issue type → add the check.
5. **test/run.mjs** — new CASE → a fixture in `test/fixtures.mjs` and a test, in the same commit.
6. **Cross-check** — the issue-type vocabulary matches between `src/verify.mjs` and SKILL.md.
7. **One-liner** — `package.json` owns the README's bold line; run `node scripts/sync-manifests.mjs`. win-hooks has no manifest or version of its own: it ships inside the agenv plugin at the repository root, whose manifests and version the version commit writes. New detection or repair capability is `feat:` (minor); fixing existing detection, docs, and refactors are patch.

### Commits and releases

**Commit messages:** a `type(scope): problem` subject of at most 72 characters, then one bullet per line, no wrapping inside a bullet, no co-author tags, no version-bump lines. The repository root's `hooks/commit-msg` checks each commit, and `.github/workflows/commits.yml` every pushed one.

**Releases.** win-hooks ships inside agenv's one plugin, `agenv@show-me-the-env`, from the repository root: the root `.claude-plugin/plugin.json` and `.codex-plugin/plugin.json` declare this folder's `hooks/hooks.json` and `hooks/codex-hooks.json`, whose commands start `${PLUGIN_ROOT}/plugins/win-hooks/hooks/run-hook.cmd`, and the patch skill lives at the root's `skills/patch`. The version commit (`tools/release/release.mjs`) writes the repository's version into those manifests and the marketplace entry, and the root `scripts/package-check.mjs` fails when any of them differs from the root `package.json`. The show-me-the-env package on npm carries this plugin's `bin/`, `hooks/`, `src/` and `package.json`: `agenv win-hooks` (`npx show-me-the-env win-hooks`) starts its CLI with every word and flag after the name, and agenv's win-hooks adapter detects and repairs through the same CLI and reads its version from the package's own `package.json`, since this one names none. win-hooks published `@lilmgenius/win-hooks` to npm from its own tags up to 1.17.0; that workflow and its runbook stay on the branch `win-hooks/20261203-130954`, and nothing in this repository publishes that package (`package.json` is `private`).

---

## Architecture

One engine, one entry point. The plugin's own hooks, the CLI, and the skill all reach the same code.

```
bin/win-hooks.mjs    entry: [patch|heal|status] [claude|codex] [--changed-only] [--announce]
src/heal.mjs         orchestration, state dir, heartbeat, changed-only guard
src/patch.mjs        scan installed plugins, write hook descriptors, rewrite hooks.json
src/verify.mjs       post-patch health checks + auto-repair (issue-type vocabulary)
src/settings.mjs     user-level hook-command rewrites: ~/.claude/settings.json, ~/.codex/hooks.json
src/rules.mjs        domain SSOT: what is incompatible, hook names, descriptor shapes
src/hosts.mjs        Claude vs Codex descriptors + plugin enumeration
src/stale.mjs        restores a plugin version an open session still runs from, as links or, above the installed one, a copy (CASE-35, 36, 38)
src/skills.mjs       links a skill folder an open session listed and lost to the same skill installed in another root (CASE-37)
src/env.mjs          functional interpreter probes, encoding-safe file IO
hooks/run-hook.cmd   cmd.exe/bash polyglot entry point (BOM-free, CASE-01)
hooks/run.mjs        dispatcher: resolves a hook name and runs it (CASE-29)
hooks/hooks.map.json what each hook name runs
```

`heal` is the silent hook-driven repair, `status` the read-only report, and `patch` the one a person runs: report, then repair only if unhealthy (CASE-30).

`src/rules.mjs` is the one module worth reading to understand what win-hooks *does*; the rest is plumbing.

See [why the engine uses Node instead of bash](docs/architecture.md#why-node-not-bash).

**Language boundaries.** Two languages, and the second one is three lines wide. Everything is Node; `hooks/run-hook.cmd` is the one exception, a cmd/bash polyglot, because cmd.exe is what dispatches a hook on Windows and cmd.exe cannot be handed a `.mjs`. Both of its halves do the same small thing — start node on `hooks/run.mjs` — so no decision lives in either. The tests add a one-line `.cmd` shim so cmd.exe's `PATH` search can find the fake `codex`. Do not introduce a third language, and do not let this boundary widen: anything a shim is tempted to decide belongs in the `.mjs` it starts.

---

## Conventions

### Hook resilience

win-hooks runs inside every session it protects, so it fails to a no-op rather than to an error.

1. **Fail-safe to no-op.** `hooks/run-hook.cmd` exits 0 when `node` is absent, and `hooks/run.mjs` exits 0 when the hook name, its target, or a usable bash is missing — each after one stderr line, because a silent no-op is the failure win-hooks exists to catch; `bin/win-hooks.mjs` exits 0 off-Windows; every per-plugin repair is wrapped so one unreadable plugin never aborts the run; interpreter probes return `null` instead of throwing.
   - **Exception:** a missing *shipped* file (`hooks/run-hook.cmd`, `hooks/run.mjs`, an `src/` module) is an installation defect, not an environmental one, and fails loud — a broken install must be visible rather than silently idle.
2. **Do work once.** Interpreter probes are memoized per process. Directory-level checks run once per install tree, not once per `hooks.json` — Codex declares one hooks file per event, so the two differ. The `UserPromptSubmit` hot path (`--changed-only`) stats a cached watch list and returns without enumerating anything (CASE-26).
3. **Bounded work.** One pass per plugin, no unbounded loops, a timeout on every subprocess.
4. **Stay quiet, except where silence is itself the bug.** A `UserPromptSubmit` hook's stdout is injected into the model's context, so progress goes to stderr and proof-of-run to disk (CASE-25). Three surfaces speak on purpose: `status` and `patch`, because a person asked for the report, and `heal --announce` at SessionStart, because a hook nobody can see is indistinguishable from one that never fired (CASE-32).

**Deliberate absence:** no context-pressure backoff. win-hooks patches files on disk, not conversation context, so there is nothing to trim — this is not a gap.

### Single sources of truth

- **`src/rules.mjs`** — every decision about what is incompatible, what a patched hook is called, and what its descriptor says to run.
- **`src/env.mjs`** — every interpreter probe and every read/write. Probes are **functional, never path heuristics**: an interpreter counts only if it actually runs (CASE-09).
- **`src/hosts.mjs`** — every Claude-vs-Codex difference.

Extend those instead of re-deriving the same probe or regex in a fifth place.

`hooks/run.mjs` is the one file allowed to hold a second copy, because it ships alone into foreign plugins and has no `src/` beside it. The copy is kept honest rather than tolerated: a test asserts the descriptor filename it reads is the one `src/rules.mjs` exports, so drift fails the suite instead of the user's session.

See [the state directory](docs/architecture.md#state-directory) for the host-local files the engine maintains.

---

## Testing

`node test/run.mjs` (or `npm test`) on every change to the scanner, patcher, or verifier. The run prints its own test count and coverage percentage, both derived at run time, so no number written here can go stale.

Three files, all Node: `test/fixtures.mjs` holds the synthetic broken plugins as data, `test/harness.mjs` the sandbox and assertions, `test/run.mjs` the tests. Unit tests exercise `src/rules.mjs` directly, since that is where the domain decisions live. End-to-end tests write a fixture into a sandbox with a private `$HOME` and drive the real pipeline, so a test run can never touch this repo's or this machine's real plugins.

**Fixtures are data, not a checked-in tree.** A fixture is a `hooks.json` plus the files it names, and a scanner test never executes one — a `.sh` or `.py` target only has to be *named* for the scanner to decide about it. As real files they would cost a second language in the test tree, a `.gitignore` per fixture to stop the root `*.bak` rule from swallowing the deliberate backups, and byte-identical copies of one plugin under three names. As strings they are one map, and BOM and CRLF become the same fixture with the corruption applied by the test.

**Exactly one fixture is executed**, by the CASE-07 end-to-end gate: heal a plugin whose hook is a `.sh` script, then run the emitted hook reference and assert on its exit status and stdout. Every other test reads the descriptor win-hooks wrote, which proves the patch is well-formed and not that it runs — the one failure mode the rest of the suite is blind to by construction.

**The one unavoidable exception** is the fake `codex` on `PATH`, since enumeration shells out to `codex plugin list --json`. That `.cmd` is a one-line shim into node; all behaviour, including the call counter proving the `--changed-only` hot path enumerates nothing (CASE-26), lives in the `.mjs` beside it.

**Deliberate absence:** no integration lane clones real plugins as fixtures. It would buy a network dependency and fixtures that break on any upstream change, to re-prove what a synthetic fixture already proves. Reproduce the shape, not the plugin.

Coverage is measured against the CASE catalogue: the runner reads every `CASE-NN` heading in `docs/cases/` and matches it against the CASE-NNs named in passing tests, and an uncovered CASE fails the run. A CASE no test can exercise — CASE-14 is a work principle, not a code path — must be listed in the waiver map in `test/run.mjs` with a written reason, and a waiver that is no longer needed fails the run as stale.

---

## Known Edge Cases & Scenarios

Every Windows compatibility issue win-hooks detects, fixes, or documents. Sections run outward from what a user sees in a broken session to the engine that keeps it fixed; within a section, in the order the engine meets them. **CASE-NN are stable IDs in discovery order, so they are intentionally not sequential here.**

- [Hook Commands](docs/cases/hook-commands.md)
- [Encoding & Line Endings](docs/cases/encoding-and-line-endings.md)
- [Path Handling](docs/cases/path-handling.md)
- [Runtime & Dispatch](docs/cases/runtime-and-dispatch.md)
- [Plugin Discovery & Hosts](docs/cases/plugin-discovery-and-hosts.md)
- [Engine Internals](docs/cases/engine-internals.md)
