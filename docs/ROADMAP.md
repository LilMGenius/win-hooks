# show-me-the-env roadmap

North star: a new machine becomes this machine's AI coding environment with one command, and `verify.ps1 -Mode Live` proves it. Every row below is judged again about every two weeks, as the global rule frontierTargets sets; a row that no longer holds leaves with its reason in the commit.

## Restore levels

Driving automation is graded by SAE J3016 from 0 (no automation) to 5 (anywhere, no driver). show-me-the-env uses the same ladder for how much of a machine comes back without a person.

| Level | What comes back | Proof | Position |
| --- | --- | --- | --- |
| 0 | Nothing: a person reinstalls and reconfigures by hand | none | |
| 1 | An inventory: what the machine runs is recorded | [`support.json`](../support.json), manifest lists | |
| 2 | Settings and lists on the same OS, restored by script and compared live | `agenv save` and `agenv load` previews, `verify.ps1 -Mode Live` | ◀ **now, Windows** |
| 3 | One command into an empty home reproduces every file, list and link type the last save recorded | an empty-home restore test in `verify.ps1 -Mode Repo` | ◀ next target |
| 4 | The same on macOS and Linux, measured on real runs | [platform coverage](./CONTRACT.md#platform-coverage) rows marked yes | |
| 5 | Every machine stays in step without being asked: scheduled save, drift found and repaired | a scheduled job and its log | |

## Coverage

Counted from [`support.json`](../support.json) by `node scripts/support-table.mjs`; Detected means installed here with nothing saved yet.

<!-- support-progress:start -->

| ✅ Full | 🟡 Partial | 👀 Detected | 🗓️ Planned | Full among installed |
| --- | --- | --- | --- | --- |
| 16 | 15 | 34 | 118 | 16 of 65 (25%) |

<!-- support-progress:end -->

## Milestones

Each milestone is a set of functional gates. None of them is a version number yet, and none has a date or a target count.

| Milestone | Gates | State |
| --- | --- | --- |
| v0.1 | private data boundary, the creator's own profile, one action contract for CLI and window, a measured timing baseline, source links kept | built and exercised on Windows and Linux; whether it is 0.1 is the founder's review |
| v0.2 | checkout-free install with PATH on clean Windows and macOS, parallel changes, recovery after an interruption | install and PATH verified on Windows and Linux; macOS unverified; parallel changes measured and kept off by default; recovery tested on fixtures only |
| v0.3 | support matrix per tool, operation and platform, inventory-to-gap contributions, verification per revision | built; contributions are drafted and sent only on approval |
| v0.5 | a desktop window over the same actions, browse, adopt and contribute, a measured decision on a native rewrite | window built in the browser; rewrite decided against on measurement |
| v1.0 | stable contracts, update and rollback, signed distribution where possible, owned support | not met: no rollback command, no signed distribution |
| Sustained | compatibility kept, a support load the maintainers can carry, adapters from contributors | not started |

## How adoption will be counted

Five counts are kept apart and never added together: profile views, adoption attempts, working installs, repeat use and contributions. A repeated view is not a reach or an install. None is collected yet, and none has a source built into `agenv`.

## Work

✅ Done · 🔨 In progress · ⏭️ Next · 🗓️ Later

| # | Work | Status | Proof | Lands in |
| --- | --- | --- | --- | --- |
| 1 | Snapshot and restore of Codex, Claude Code, CLIProxyAPI and OpenCodex settings, with home paths tokenized | ✅ Done | `test/save.test.mjs`, `test/load.test.mjs` at 5dc783c915d8 | `adapters/profile-files.json`, `src/save.mjs`, `src/load.mjs` |
| 2 | Hidden CLIProxyAPI service task and launchers | ✅ Done | `test/adapters/cli-proxy-api.test.mjs`, `test/cases/cli-proxy-api.mjs`, `test/cpa-launcher.test.mjs` at 5dc783c915d8; clean-guest service receipts at ca5e47a7143a | the service operation in `adapters/cli-proxy-api/adapter.mjs`, `launchers/` |
| 3 | Manifest lists follow the machine both ways: `agenv save` reads npm globals, Claude and Codex plugins, MCP servers, ChatGPT connectors, Chrome, VS Code and gh extensions and every package list from the machine, and `agenv load` adds each missing entry with its owner tool and also restores the user environment, PATH entries, git config, skill packages and skill links; a manifest section neither handles fails `test/lists.test.mjs` unless its exclusion names a reason. Conda environments are read but not created, and derived artifacts are not re-derived | ✅ Done | `test/lists.test.mjs`, `test/package-lists.test.mjs`, `test/windows-path.test.mjs`, `scripts/link-skills.test.mjs` at 5dc783c915d8 | `src/lists.mjs` |
| 4 | Hourly omo shim repair task | 🔨 In progress | `scripts/omo-shims.test.ps1` only: `agenv load` registers no shim task yet | `scripts/repair-omo-shim-task.ps1` |
| 5 | Supported-program registry rendered as the README tables, checked against the manifest | ✅ Done | `scripts/support-table.test.mjs` at 5dc783c915d8 | `support.json`, `docs/SUPPORT-MATRIX.md`, `scripts/support-table.mjs` |
| 6 | Deterministic save, load and init: one script per skill, ssotize-local link types recorded and restored, empty-home restore test | 🔨 In progress | | `skills/save`, `skills/load`, `skills/init`, `scripts/` |
| 7 | MCP servers and ChatGPT connectors as manifest lists; connectors are recorded and reconnected by a person | 🔨 In progress | | `manifest.json`, `scripts/snapshot.ps1` |
| 8 | Local model runners (Ollama model list, `OLLAMA_*` variables, LM Studio settings) and CLI tool configs (gh and its extensions, Vercel, AWS, gcloud) | 🔨 In progress | | `support.json`, `manifest.json` |
| 9 | Claude's `~/.claude.json` MCP block, extracted apart from its account and session state | ⏭️ Next | | `scripts/snapshot.ps1` |
| 10 | One adapter per program: detect, capture, restore and verify together, and `support.json` generated from the adapters | ⏭️ Next | | `scripts/adapters/` |
| 11 | Chrome extension list for the working profile, and Aside settings that are not account state | ⏭️ Next | | `manifest.json` |
| 12 | Preferences of the game engines and creative tools installed here: Unity, Unreal Engine, Godot, GameMaker, Visual Studio, Photoshop, Illustrator | ⏭️ Next | | `manifest.json` files |
| 13 | macOS terminals and shells (Ghostty, iTerm2, tmux, cmux, Zsh, Bash, Starship) before the first Mac restore | 🗓️ Later | | `manifest.json` files with a macOS flag |
| 14 | A real macOS and Linux restore, recorded in platform coverage | 🗓️ Later | | `docs/CONTRACT.md` |
| 15 | Planned programs move up once installed with state worth carrying | 🗓️ Later | | `support.json` |

## Memory pressure during shared work

Before scheduling hourly maintenance, compare the same long-lived process across two samples: executable version, PID, start time, private bytes, working set and connections, alongside host available memory. Record the runner VM's startup requirement separately. Trimming working sets can temporarily free RAM for a runner, but does not release private allocations. An increase over one interval alone does not establish a leak.

On Windows an existing on-demand elevated trim task can already empty system working sets. Its exit code does not measure subsequent hard faults or the time a running browser test spends paging its data back in. A persistent orphan watcher already monitors CPU. Launching another watcher on every clock mark would duplicate it. Before unattended trimming, calibrate a low-memory trigger against measured runner failures, test recovery under representative traffic, and establish an exclusion shared by active timed tests and their coordinator. Until those conditions are measurable, keep trimming operator-triggered. Do not restart an active proxy or session host to recover memory without its operator.

A future hourly check should run once at the top of the Seoul hour so the operator can detect missed intervals independently of any agent session. Append one receipt per invocation with its time, available memory before and after, action or skip reason. Live verification must detect a missing receipt after an expected invocation, following [scheduled operation verification](./CONTRACT.md#scheduled-operation-verification).
