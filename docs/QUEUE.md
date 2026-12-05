# The queue: agent sessions on your runners

`agenv run --queue <queue file>` starts queued agent sessions on your runners whenever a session slot is free there. A pass reads every runner's load over SSH, notices the units that ended and brings their results home, picks in queue order every unit that fits a free slot, and starts the picks a few seconds apart. `--watch` runs a pass again one minute after each pass ends, so a slot an ended unit freed pulls the next unit within about a minute. `--shadow` runs the same pass and launches, writes and fetches nothing, so a new dispatcher can be compared with the one it replaces before it takes over. Attaching a runner and what it may hold is [MACHINES.md](./MACHINES.md).

A runner session holds no sign-in, key or token. Its agent CLI reaches the model through a route on the runner that answers a placeholder token (`agenv run --routes` keeps them, under The model routes), and its commits stay on the branch `fleet/<name>` of its own clone there until you fetch, read and sign them: `agenv run --fetch` prints the fetch line, and `agenv machine fetch` keeps the commit under a ref of its own. Each pass also carries them to `refs/rescue/<name>` on the repository's remote (Carry and the cut mark, below), so no commit lives only on a runner.

## Commands

| Command | What it does |
| --- | --- |
| `agenv run --queue <file> [--watch \| --shadow]` | One pass, a pass every minute, or a pass that starts nothing |
| `--skip`, `--hold`, `--release`, `--retry <ids>` | Change the kept state: skipped and held units wait, a released one may start, a retried one starts again as `<name>-r<n>`; under `--watch` they apply at the first pass |
| `--only <ids>`, `--place <id>=<runner>`, `--cap <n>`, `--effort <id>=<level>` | Every pass of this command: only these units, this runner, this many sessions a runner, this effort |
| `agenv run --session <name> --runner <id or auto> --prompt <file> [<checkout>@<commit>]` | Starts one session by hand, with `--write`, `--model`, `--effort`, `--minutes`, `--branch` and `--inputs <folder>` |
| `agenv run --sessions [--runner <id>] [--session <name>]` | One line a session: done, or running since when and how long silent, and how often it was continued |
| `agenv run --fetch <name> --runner <id> [--also <path>[=<name>]]` | Brings a session's results home and prints the branch to fetch |
| `agenv run --routes` | Keeps the relays and runner tunnels the settings name, until stopped |

A pass exits 0; a pass that could not read the queue or the state exits 1, and `--watch` logs the failure and runs the next pass on time. `--session` and `--fetch` exit 70 when the runner could not take or give the session, and `--session --runner auto` exits 75 when every runner is full.

## A runner's limits

Each runner has a session cap, a free memory floor, a priority class and whether it avoids visual work. Its row in your register wins over its entry in the settings, which wins over the settings' defaults, and `--watch` reads both files again before every pass, so a limit you change holds from the next pass. A runner someone plays or draws on keeps that person's machine responsive: a lower cap, a floor that leaves the memory they need, `priority` `BelowNormal` (or `Idle`) so its sessions start in that class and pass it on to what they run, every process of the runner folder still at Normal lowered to it at each pass, and `avoidVisual` so visual and GPU units go elsewhere. A priority class is one of `Idle`, `BelowNormal`, `Normal` and `AboveNormal`.

## The fleet settings

Your own file: `--fleet <file>`, else `fleet.json` in agenv's state folder (`--state-root`). It holds every value of your machines; the product holds none.

| Key | Meaning | Default |
| --- | --- | --- |
| `runners` | `[{ id, host, machine, gpu, cap, minFreeGB, priority, avoidVisual, drain }]`: `id` names the runner in the state and the log, `host` is its ssh host, `machine` is its machine name (a unit's start note may give it, and its register row has it as `host`), `gpu: true` takes the GPU units; `cap`, `minFreeGB`, `priority` and `avoidVisual` are the runner's own limits. Set `drain: true` or a maintenance record such as `{ by, since, reason }` to stop new queue starts there; remove it or set it to `false` to restore capacity at the next pass | required; `drain` is off by default |
| `register` | Your register of machines (`agenv machine register`); a runner's row there sets its limits over its entry here: `sessionCap`, `reserveFreeGB`, `sessionPriority`, `avoidVisual` | none |
| `runnerRoot` | The folder on each runner that holds `sessions/`, `bin/`, `shared/` and the bare repositories | required |
| `workspace` | The folder here that holds your repository checkouts by name | required |
| `agentCli` | The agent CLI on the runners, absolute or under `runnerRoot`; its sessions count as its processes under `<runnerRoot>/agents` | required |
| `routes` | `{ claude, gpt }`: the model routes a session reaches on its runner; GPT and Grok require `gpt` (opencodex) | `claude` required |
| `routeToken` | The placeholder token the routes take | `relay` |
| `cap`, `minFreeGB` | Sessions a runner takes, and the free memory under which it takes none, for a runner that sets neither | 6, 3 |
| `inputsRoot` | The folder a unit's `prompt` and input paths are read under | `workspace` |
| `state`, `log` | The queue state and the pass log | `queue-state.json`, `queue-launch.log` beside the queue file |
| `inputsDir`, `promptsDir`, `resultsDir` | Staged inputs, copies of the launched prompts, the results brought home | `session-inputs`, `launched-prompts`, `sessions` beside the queue file |
| `cliVersion`, `runnerNode` | The CLI version a session records; node on the runners | none, `C:/Program Files/nodejs/node.exe` |
| `sessionEnv`, `sessionPath` | Environment every session gets, and folders put first on its PATH | none |
| `sessionPrompts` | `{ continuePrompt, routePrompt }`: your wording of the turns that continue a session | English wording |
| `promptNotes`, `promptReplace` | Notes appended to every launched prompt, and `[from, to]` pairs replaced once | none |
| `skipFolders` | Input folder names never copied, beside `node_modules`, `.git` and any `*.local` | none |
| `preflight` | `{ command: [...], also: [[...]] }`: your dispatch check and any further checks, run for each unit about to take a slot (below) | none |
| `sweep`, `alertFile` | `{ hours, skip }`: how far back a pass looks for finished sessions nobody brought home, and name patterns of sessions another pipeline brings home; the file for found results and active queue wait alerts | 24 and none; `queue-alerts.md` beside the state |
| `models` | The model rule's files, below | below |
| `relays` | `[{ port, upstream, key, logDir }]`: a relay on this machine's loopback `port` to the proxy `upstream` (an http address on this machine); `key` `cli-proxy-api` puts that proxy's key in the placeholder's place, none passes the placeholder on | none; `logDir` `relay-logs/<port>` beside the settings |
| `tunnels` | `[{ runner, remote, local }]`: an ssh reverse forward from port `remote` on the runner's loopback to the relay port `local` here | none |
| `routesLog` | The routes' log, one line per relay start and tunnel event | `routes.log` beside the settings |

## Replenish the queue during watch

Set `autofill.command` in the fleet settings to an argument array beginning with `node` or an absolute executable. The watch runs this command without a shell when the waiting count that can use free seats is below the fleet's free seats. The request cap is the shortage plus one spare so the next vacancy between passes already has work. Keep the command read-only. Manual passes, `--shadow`, and restricted watches using `--only` skip replenishment.

The command reads one JSON object on stdin with `workspace`, `freeSeats`, `waiting`, `limit`, `occupied` (ledger references of active, pending or operator-held work), `activeNames` (live runner sessions) and `existingIds`. It returns `{"candidates": [...]}` on stdout, in priority order. Each candidate has a stable `id` and session `name`, a `repository`, `ledgerEntry`, `title`, relative `files`, and inline `promptText`. The watcher stores each prompt and appends its queue unit, keeping existing rows and applying the usual dispatch checks and model admission. The work-kind table classifies each candidate's deliverable. Autofill pins Sol at high effort for ordinary work, Grok at xhigh for clerical kinds, and the kind's Claude route and effort for creative work.

## The queue file and the state

The queue is `{ units: [...] }`, other keys kept for you. A unit has `id`, `name` (the session's name: lowercase letters, digits and dashes), `repository` and `base` (`<repository>@<ref>`), `prompt`, `files` (the paths it may edit, or `<repository> (batch; ...)`), `inputs`, `minutes`, `machineClass`, `startNow` and `ledgerEntry`, and may have `parallelSafe`, `visual`, `skills`, `kind`, `model`, `modelPinned`, `effort` and `title`. An input `inputs/<file>` is that file at the root of the unit's repository; any other input is a path under `inputsRoot`, copied unless the unit works in `inputsRoot`'s own repository and that repository tracks the path (it is then already in the session's checkout), and a folder over 50 MB is copied once per runner, read-only, and linked into each session.

The state keeps `launched` (id to `{ name, host, at, kind, model, minutes, effort }`, and once ended `ended, endStatus, fetch, tip, last`), `skip`, `hold`, `retry`, `noCheckout`, `skillHeld`, `throttled` (model to the time a session ended on a 429 or model-route failure), `carried` (session name to `{ sha, to, at }`, its head and where it is: `refs/rescue/<name>` or the origin branch holding it, with `error` after a failed carry), `cut` (id to the cut launches, each `{ name, host, at, ended, endStatus, sha, why, note }`) and `lastPass` (`at, launched, waiting, free`, and `waitingFor`: per runner, the waiting units it could start once it had a slot, excluding known dispatch-check and model holds). A board that shows your runners' free slots reads `lastPass` beside them. A key is added, never renamed. You may add to or take from `hold` and `skip` in the file while the watch runs: a pass that saves keeps the additions and removals made since it read them, and a launch reads both lists from the file again just before it starts its session.

## The dispatch check

`preflight.command` is a program and its arguments, run on this machine for each unit that has a runner with a free slot, before it takes the slot; its first word is `node` or an absolute path, and `{ledgerEntry}`, `{repository}`, `{workspace}`, `{files}` (the unit's paths joined by `, `), `{prompt}` (the unit's prompt file), `{id}` and `{name}` take the unit's values. An argument that is only a placeholder with no value is left out together with the flag before it. `preflight.also` lists further checks in the same form, run in order once the command passes. Exit 0 lets the unit start, and the first `block` a JSON answer carries is appended to the prompt; any other exit holds the unit, logs the answer's `faults` (or what it printed) once, and leaves the slot to the next unit. A batch whose `files` name no path gives the check nothing to compare, so it starts without the check, with a log line saying so, and the batch rule under Collisions decides what runs beside it. A shadow pass runs the check too, so it shows what would be held.

## Queue wait alerts

The state keeps `waits`, by unit ID: `{ passes, reason, alerted }`. A live pass counts a dispatch-check hold, a missing-skill hold, or a wait on a ledger entry another unit is serving. A full runner alone is not a hold. A new reason replaces the previous one without breaking the streak; a pass where no such block is observed resets the count. Shadow passes and discarded plans do not count.

After five consecutive observations, `queue-alerts.md` lists the unit ID, count and latest reason, and `pass done` names the alerted IDs. Exit 2 from any dispatch check is a queue row fault and alerts on the first observation. An alert stays until the unit starts (or a live session is adopted) or the row is skipped or removed. If the block was not observed on the latest pass, the entry says so and shows the last reason. The active wait list is refreshed without removing found-result alerts.

## Decisions

Each decision a pass makes, and the test that holds it (`test/machines-queue.test.mjs` unless named).

| Decision | Rule | Test |
| --- | --- | --- |
| Free slots | A runner has its cap minus its running sessions, none under its free memory floor or unread; each pick takes one, in queue order; `--cap` replaces every cap | slots, runner limits |
| Leader | A runner whose register row or settings entry has a `role` saying leader, whose machine or ssh host a register leader row names (host `local` naming this machine), or that is this machine while the register names it the leader, has no slot whatever `--cap` says and is never a candidate; a unit `--place`, its class or its start note puts on the leader is refused with one log line while the reason stands and is never moved to another runner; `startSession` refuses the leader before anything is sent, and refuses a runner whose start check answers with a leader's `COMPUTERNAME` | leader (three), leader (`test/machines-session.test.mjs`, two) |
| Drain | A draining runner has zero free slots even with `--cap`, takes no new units even with `--place`, and is named as draining in the pass log. Existing sessions keep running and are tracked as usual. Other eligible runners can still take work | drain |
| Who waits | Launched, skipped and held units, units outside `--only`, and units for your own machine (class `leader`, or a start note saying leader lane) are passed over | selection, runner units |
| Collisions | Two units of one repository collide when one's files are a prefix of the other's, `out/` aside; both `parallelSafe` never collide; two batch units collide only on one ledger file or when either names none; a unit colliding with a running or picked unit waits | overlap (three), selection |
| Surface | A files word that is no path (no slash, no file name, no glob) names no surface and collides with nothing | surface |
| Ledger entry | A unit waits if a running or picked unit serves the same `ledgerEntry`, unless all of them have `parallelSafe: true` and declare only session output paths (`out/` in the checkout or `../out/` beside it) or no writes (`files: []`). Read-only judgment batches can fill free slots; repository edits and unspecified write scopes still run one at a time on the same entry. | ledger entry |
| Dispatch check | With `preflight` set, a unit it holds waits with its reason logged once, and one it lets go carries its block; a batch whose files name no path starts without it, logged | dispatch check (three) |
| Placement | `--place`, else the GPU runners for a GPU unit, else the runner its start note names while that one has a slot, else the most free slots first, ties in settings order; a runner that avoids visual work takes no visual or GPU unit unless `--place` names it | placement, visual reserve |
| Skill preflight | A runner whose sessions lack a skill the prompt names (`$name` or `namespace:name`, among the skills this machine has) does not take the unit; the hold is logged once | skill preflight, skill names |
| Checkout | A unit whose repository has no checkout in the workspace is logged once while missing and leaves the waiting count until its checkout is available | checkout |
| Commit | A pick starts from the base the queue pins: `origin/main` (fetched once a pass) for `@origin/main`, otherwise the named ref or commit, a full commit id the checkout lacks fetched once by that id; a base that resolves to no commit is refused with a log line and keeps the slot free | commit |
| Run names | `--retry` counts and forgets the launch, and the unit runs as `<name>-r<n>` | state options |
| Prompt | A retry's branch follows its run name, your replacements apply, your notes are appended | prompt |
| Ended units | A unit no live wrapper holds and whose status is not running is fetched home and recorded; a 429, rate limit or overload marks its model throttled | pass: an ended unit |
| Carry | Each live session, each session as it ends and four earlier ended ones a pass have their head carried to `refs/rescue/<name>` unless an origin branch holds it; no branch is made | carry (`test/machines-carry.test.mjs`) |
| Cut mark | A session ended on its time limit, a non-zero exit, without DONE, or with its head on no remote gets the cut note and goes back to the queue under its next run name; three cuts hold it; a session that ended on its own BLOCKED line is never cut | cut mark (three), ledger key (`test/machines-carry.test.mjs`) |
| Name taken | A session folder of the unit's name that this state never recorded is kept; with no live wrapper the unit runs next as `<name>-r<n>`, with a live one the session is recorded as the unit's | cut session, live session |
| Results nobody fetched | A finished session (`out/DONE`) on a runner that no launch here recorded, no results folder here holds and no `sweep.skip` pattern names, finished within `sweep.hours`, is fetched home (three a pass), kept under `found` in the state and written as a line to the alert file; a shadow pass only names it | results |
| Fetch | A fetch brings home the session's `out/` and prompt, its STATUS.md files and `work/out`, leaving on the runner each folder in `work/out` that holds a git work tree or repository, `node_modules` or a link (the rest is staged there and copied once), and names what it left; every copy of one fetch shares two minutes, so a slow copy cannot hold a pass | results (two, `test/machines-session.test.mjs`) |
| Launch | Each pick gets its model, then its session; a failed start is not recorded and the unit waits | pass: an ended unit, pass: a unit whose session start fails |
| Shadow | A shadow pass reports its picks and starts, writes, fetches and lowers nothing | shadow pass (two) |
| Watch | A pass one minute after each pass ends; state options apply at the first. Selection rereads the queue after load and reconciliation. Before dispatch on every fifth pass, a fresh shadow compares picked unit IDs under the same watch filters. A mismatch logs `watcher stale` with the differing IDs, discards the plan and replans once from disk without clearing saved state. | watch, watch self-check |
| Waiting by runner | `lastPass.waitingFor` counts the waiting units each runner could take with a slot. Units recorded in `preflightHeld` stay in the global `lastPass.waiting` count but not in any runner's count. A later successful dispatch check clears the hold. | runnable by runner, pass: a dispatch-held unit |
| Settings | The settings must name runners, the runner folder, the workspace, the CLI and a route; a register row sets its runner's limits, and a cap, floor or priority out of range is refused | settings, register |
| Priority | A session starts at its runner's priority class, and the runner's processes still at Normal are lowered to it each pass | priority, load (`test/machines-session.test.mjs`) |
| Live settings | `--watch` reads the settings and the register again before each pass | watch: the settings are read again |

## Carry and the cut mark

A runner holds no sign-in, so a session's commits used to sit in its work checkout until someone fetched them: one DONE session's nine commits stayed on its runner for two hours, and a session its time limit cut ended with its commits unpushed while its ledger line still read as in progress. `src/machines/carry.mjs` carries them, and a pass marks the sessions that did not finish.

- Carry. Each pass reads the head of every live session's work checkout (`<runnerRoot>/sessions/<name>/work`) over the same ssh path the fetch line uses, fetches it here into `refs/agenv/carry/<name>` of the repository's checkout in your workspace, and, when no origin branch holds it, pushes it from here to `refs/rescue/<name>` on that checkout's `origin` (force-updated, so a rewritten head moves the ref). No workflow watches `refs/rescue`, so a carry starts no CI run, and no branch is created, moved or deleted: pushing rescued commits as branches once started one CI run per branch and held up a production deploy. A head unchanged since its last carry is only read. A session is carried once more as it ends, and sessions that ended before any carry are carried four a pass. Every push logs one `carry` line and a failure one `carry FAILED` line; the push never asks for a sign-in, and your own pre-push hook still runs.
- Cut mark. A session that ended on its time limit, on a non-zero exit, without writing DONE, or with its head on no remote after the carry is cut. The pass appends `cut: <machine> <runnerRoot>/sessions/<name>/work, <last commit> (carried to refs/rescue/<name>)` to its unit's `ledgerEntry` in the queue file (`not carried: <reason>` when the carry failed), moves the launch to `cut` in the state and puts the unit back in the queue as a retry, to run as `<name>-r<n>`; it is never marked done. A unit cut three times is held, and `--release` starts it again. A session that ended on its own `BLOCKED` line is never cut, whatever its exit: it named its blocker, and the same prompt meets it again, so the unit stays ended until its prompt or inputs change and `--retry` starts it. A DONE session whose head an origin branch or its rescue ref holds gets no note. The dispatch check and ledger-entry rule read the entry without its cut notes.

## The model a unit runs on

The picker reads the [work-kind table](../src/machines/work-kinds.mjs), checks the daily Claude allowance, and observes route cooldowns. See [model selection](./QUEUE-MODELS.md) for pins, paired decisions, required fleet settings and how to preview before dispatch.

## A session on the runner

`<runnerRoot>/sessions/<name>` holds `prompt.txt`, `launch.json` (mode, model, minutes, effort, CLI, routes, environment), `work/` (the clone on `fleet/<name>`, with `inputs/`), `config/` (the CLI's config, its skills linked to the runner user's `~/.claude/skills`), `out/` (`stream.jsonl`, `result.md`, `continues.json`, `session.json`, `status.json`, `DONE`, `runner.log`), `pid.txt` and `branch.txt`. The wrapper `<runnerRoot>/bin/agenv-session-run.mjs` (`src/machines/session-run.mjs`, copied when it differs) runs the CLI with background tasks off and long foreground limits. Every non-interactive bash a session starts sources `<runnerRoot>/bin/runner-guard.sh` (`src/machines/runner-guard.sh`, copied when it differs and named in the session's `BASH_ENV` unless `sessionEnv` names another): it refuses `taskkill` by image name or filter and `killall`, since every session on a runner runs as node.exe and claude.exe and one such kill ended every session on a runner on 2026-12-03, and it lets a kill by PID through. A write session whose prompt keeps a STATUS.md and ends its turn without a last line starting DONE or BLOCKED is continued on its conversation: at most three times, never after a continuation that left STATUS.md as it was, only with five minutes of budget left, after what it left running ends (at most 30 minutes), and after its model route answers again (a run the route ended counts apart, at most four). `--resume <dir> [--note <file>]` and `--after <dir> [--note <file>]` on the runner continue a session by hand or deliver a note as one turn. Tests: `test/machines-session-run.test.mjs`, `test/machines-session.test.mjs`.

If the Windows CLI exits with `0xC0000409`, the wrapper tries one resume in the same checkout and conversation before the queue sees the final exit. The write session's prompt must name STATUS.md, there must be no DONE or BLOCKED line, and it needs a conversation ID, a working route and at least five minutes of its budget. The resume counts separately. A second fail-fast or a resume that gives no answer leaves a nonzero exit for the queue. `continues.json` records each child PID, exit code and observed exit time, even if the resume succeeds.

## The model routes

`agenv run --routes` keeps the routes your runner sessions name (`routes`) until it is stopped. A relay listens on its port on this machine's loopback, refuses a request without the placeholder token before it reaches the proxy, puts the proxy's key in the token's place when its `key` says so (read once at start from `config.yaml` under `CLI_PROXY_API_HOME`, never written or logged), streams the answer back as it arrives and writes one JSON line per request to its day's file in `logDir`. A tunnel is one `ssh -N -R` from this machine that brings the runner's port `remote` to the relay port `local` here, so the key never reaches the runner. A relay whose port another process holds takes it within a quarter of a second of it coming free, so a keeper started before the one it replaces is stopped keeps the routes down for under a second. A tunnel's ssh outlives the keeper that started it, and the next keeper takes over each one it finds by its command line. An ssh that exits starts again after 10 s, 10 s more for each exit within a minute of its start, at most a minute; one the runner refused because an sshd whose client is gone still held its port has that sshd stopped first; and every minute each runner is asked which tunnel ports listen there, and one closed for two readings while its ssh runs is restarted, its ssh ended only while that process number still runs it. Tests: `test/machines-routes.test.mjs`.

## What the earlier launcher did that this does not

Moving the launcher here dropped what nothing used any more: a hold file from the account guard (it holds at 0%), copying the renamechk skill to runners (the runner skill sync links every skill), a local folder or extra refs as a session's work, the rea MCP files, finishing wrappers from before continuation existed, and the stall line in the log (a board reads the state's free slots and waiting units instead).
