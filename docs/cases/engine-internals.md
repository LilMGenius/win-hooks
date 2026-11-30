# Engine Internals

## CASE-05: Patched JSON validation failure
- **Symptom**: After patching, `hooks.json` was invalid JSON.
- **Root cause**: awk `index()` text replacement could produce invalid JSON on a partial match, which is why a validate-and-restore-from-`.bak` dance existed at all.
- **Fix**: Structurally impossible now. `hooks.json` is `JSON.parse`d, mutated as an object, and re-serialized. The backup remains, but as the record of the pre-win-hooks state that CASE-16 repair reads, not as a rollback target.

## CASE-21: Python not installed
- **Symptom**: JSON validation and verification used to fail when Python was the only available runtime.
- **Fix**: The Python dependency is gone. Node parses the JSON and normalizes BOM/CRLF. Python is now only ever a *target* to be wrapped, never a tool win-hooks depends on.

## CASE-15: Scanner returns empty but hooks are broken
- **Symptom**: The incompatibility scan outputs nothing, yet plugins error on load.
- **Root cause**: The scanner detects incompatible *commands*; it says nothing about encoding corruption or a descriptor that went missing after patching.
- **Fix**: `verify` is a separate, post-patch pass covering JSON validity, BOM, CRLF, missing descriptors, broken descriptor entries, recursive scripts, and interpreter availability. Both passes run on every heal.

## CASE-16: A patched hook has no descriptor, or the dispatcher itself is gone
- **Symptom**: A patched hook names something `_hooks/hooks.map.json` has no entry for, so the dispatcher refuses it — or the hook silently never runs when `run-hook.cmd` itself is missing. Causes: interrupted patching, or external deletion.
- **Root cause**: Two gaps. The old check extracted the wrapper name with `grep -o '_hooks/run-hook.cmd[^"]*'`, which stopped at the escaped quote and lost the name, so the normal patched form reported a false "healthy". And the scanner skips already-patched hooks, so the advertised "just re-run patch" remedy could never fire.
- **Fix**: `verify` parses the patched command properly and checks for both dispatcher files and an entry under the named hook in one pass, scoped to the hook dir so a plugin shipping its own `hooks/run-hook.cmd` is not falsely flagged. `verify --fix` **recreates** a missing entry: a `bash` entry on the forwarded target when the patched command carries the real one as a trailing argument (the CASE-24 family), otherwise by replaying the naming rule over `hooks.json.bak` to recover the original command and re-deriving it through `hookEntry`, so a rebuilt Python entry gets a freshly probed interpreter (CASE-09). A wrapper *file* left under that name by a pre-descriptor install is deleted in the same repair, so the migration bridge in `run.mjs` never becomes a second supported layout. Either missing dispatcher file is restored from the shipped template.
- **Note**: `verify` heals the *disk* only, so a running session stays broken under the CASE-13 mid-session caveat.
- **Issue types**: `wrapper_missing` and `cmd_missing` — same detection pass, same root-cause family, both auto-repaired.

## CASE-17: Silent error suppression hides failures
- **Symptom**: No error output, but hooks don't work.
- **Root cause**: An earlier version applied `>/dev/null 2>&1 || true` to everything.
- **Fix**: Failures surface on stderr and in the heartbeat. Suppression is scoped to exactly the places where a no-op is the *correct* outcome (a missing runtime, an unwritable log), never to real work.

## CASE-25: SessionStart self-heal silently times out / leaves no proof of run
- **Symptom**: The auto-patch never seems to fire — a plugin that reverts to an incompatible form stays unpatched across sessions, with no `.bak` and no descriptor, yet running the repair by hand fixes it instantly. No error, and no way to tell whether the hook ran at all.
- **Root cause**: Two compounding gaps. (1) **Too slow.** The shell pipeline double-scanned every plugin and spawned `node`/`powershell` per plugin (~21-28s across ~18 plugins), crossing the SessionStart timeout under load — and a timeout-kill emits no error, so Claude Code killed the hook **silently**. (2) **No observability.** The happy path wrote nothing, so a healthy run, a timeout-kill, and "never dispatched" were indistinguishable.
- **Fix**:
  - **Make it fast instead of making the timeout bigger.** The Node rewrite put a full repair run well under a second, ~100× under the flat `60` second timeout in `hooks/hooks.json`. An earlier version self-sized that timeout by rewriting its own `hooks.json`; that machinery is **deleted**. It compensated for fork cost rather than removing it, dirtied the working tree, forced `--changed-only` to special-case win-hooks' own plugin to avoid a self-trigger loop, and made the shipped default meaningless.
  - **The `timeout` field is in SECONDS**, in both hosts. It shipped as `60000` — nominally 16.6 hours — which is not a longer safety margin but the absence of one: a hung run would have hung the session instead of being killed. Any new value goes in seconds.
  - **Heartbeat.** Every run appends one line to `~/.claude/win-hooks/last-run.log` — disk only, rotated at 50 lines — recording duration, plugins scanned, plugins patched, settings repairs, verify fixes, and remaining issues. Reading it answers "did it heal?"; `patch` surfaces the last few lines. It does *not* answer "did the hook fire", because a hand-run repair writes the same line — that is CASE-32.
- **Note**: win-hooks' own reliability infrastructure, not a detected defect, so it adds **no issue type**.

## CASE-32: A hook that succeeds silently cannot be told apart from one that never fired
- **Symptom**: nothing on disk, and that is the report — win-hooks' own author could not tell whether Claude Code was dispatching the SessionStart hook at all, having never once seen it patch anything without running `/win-hooks:patch` by hand.
- **Root cause**: two states share one appearance. A healthy run writes nothing to stdout, so a hook that ran and found nothing to fix looks exactly like a hook the host never dispatched. The heartbeat cannot separate them either, because a hand-run repair appends the same line to the same `last-run.log`. Measured before changing anything: Claude Code *does* dispatch it — a `claude -p` run from an unrelated directory appended a fresh heartbeat line and moved `stamp` — so the hook was healthy and its silence was the whole defect.
- **Fix**: `heal --announce` prints one line to stdout naming the host, hook files checked, repairs made, and issues left open, and both hosts' SessionStart entries carry the flag. Only SessionStart: `UserPromptSubmit` keeps reporting to stderr, because its stdout is injected into the model's context on every prompt. The test asserts that in both shipped manifests `--announce` appears **iff** the event is SessionStart, so the pairing cannot drift.
- **Shape**: a plain line, not a hook-output envelope. Measured on both hosts: Claude Code quotes the line back in-session, and a Codex rollout records a bare marker written to a SessionStart hook's stdout as a `developer` message whose text is that marker. Both inject the stdout **as it stands**, so `{"hookSpecificOutput": ...}` would buy nothing and cost a shape a person cannot read when they run the same command by hand.
- **Note**: win-hooks' own infrastructure, not a detected defect, so it adds **no issue type**.

## CASE-26: Mid-session plugin update leaves patches un-restored until next session
- **Symptom**: A plugin updated *within* a session (a `/plugin` bump, then `/reload-plugins`) reverts to an incompatible form and stays broken for the rest of the session. Running the fix by hand is the only remedy, and it recurs on every update.
- **Root cause**: The only self-heal trigger was **SessionStart**, which fires once, before any mid-session update. `/plugin` overwrites the patched `hooks.json` afterwards, and no reload re-fires SessionStart (CASE-13).
- **Fix**: A second trigger — a `UserPromptSubmit` hook running `heal --changed-only`.
- **Cost**: The guard must not enumerate. Listing Claude's plugins parses a manifest; listing Codex's spawns `codex plugin list --json` and reads a manifest per plugin — far too much to pay on every prompt. So each full run writes `seen.json`, the paths its stamp covers: every `hooks.json` it scanned, their parent directories, and the host's registry (`installed_plugins.json` and `settings.json` for Claude, `config.toml` for Codex, where every install, removal, and enable is recorded). The guard stats that list and nothing else. An updated hook moves a file's mtime, an added or removed hook file moves its directory's, an installed or removed plugin moves the registry's. A false positive costs one full heal; there is no false negative, because nothing can change a `hooks.json` without moving a watched path.
- **Behavior**: When something did change it runs the same repair path as SessionStart and reports to stderr only. The stamp is written **last**, after every `hooks.json` the run rewrote, so a repair never re-triggers itself.
- **Note**: win-hooks' own infrastructure, not a detected defect, so it adds **no issue type**, and like every repair it heals the disk only (CASE-13).

## CASE-30: one job was split across two commands and two files
- **Symptom**: nothing on disk — a usability defect in two layers. A non-developer had to choose between a status command and a fix command, and the report-then-repair-only-if-needed order was written as steps in a markdown prompt, so it held only while the model followed them. Underneath, the same procedure was written twice: `commands/patch.md` for the typed `/win-hooks:patch` and `skills/patch/SKILL.md` for auto-invocation on a symptom, duplicating the invocation, the issue vocabulary, the heartbeat, and the `/reload-plugins` caveat.
- **Fix**: One verb, one file. `win-hooks patch` inspects, prints the issue table, returns if the host is already clean, and otherwise heals, re-inspects, and prints the state after repair — one path in `bin/win-hooks.mjs` instead of three steps in a prompt. `skills/patch/SKILL.md` is the only surface: **a skill is a superset of a command.** Verified against Claude Code 2.1.234 — a skill carrying `argument-hint` and `allowed-tools` is invocable as `/win-hooks:patch claude` with `$ARGUMENTS` substituted, and it additionally auto-invokes on its `description` triggers, which a command cannot do. `commands/` is deleted; `heal` and `status` remain the primitives `patch` composes.
- **Note**: win-hooks' own surface, not a detected defect, so it adds **no issue type**.
