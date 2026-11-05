# show-me-the-env roadmap

North star: a new machine becomes this machine's AI coding environment with one command, and `verify.ps1 -Mode Live` proves it. Every row below is judged again about every two weeks, as the global rule frontierTargets sets; a row that no longer holds leaves with its reason in the commit.

## Restore levels

Driving automation is graded by SAE J3016 from 0 (no automation) to 5 (anywhere, no driver). show-me-the-env uses the same ladder for how much of a machine comes back without a person.

| Level | What comes back | Proof | Position |
| --- | --- | --- | --- |
| 0 | Nothing: a person reinstalls and reconfigures by hand | none | |
| 1 | An inventory: what the machine runs is recorded | [`support.json`](../support.json), manifest lists | |
| 2 | Settings and lists on the same OS, restored by script and compared live | `snapshot.ps1`, `bootstrap.ps1`, `verify.ps1 -Mode Live` | ◀ **now, Windows** |
| 3 | One command into an empty home reproduces every file, list and link type the last save recorded | an empty-home restore test in `verify.ps1 -Mode Repo` | ◀ next target |
| 4 | The same on macOS and Linux, measured on real runs | [platform coverage](./CONTRACT.md#platform-coverage) rows marked yes | |
| 5 | Every machine stays in step without being asked: scheduled save, drift found and repaired | a scheduled job and its log | |

## Coverage

Counted from [`support.json`](../support.json) by `node scripts/support-table.mjs`; Detected means installed here with nothing saved yet.

<!-- support-progress:start -->

| ✅ Full | 🟡 Partial | 👀 Detected | 🗓️ Planned | Full among installed |
| --- | --- | --- | --- | --- |
| 18 | 14 | 33 | 118 | 18 of 65 (28%) |

<!-- support-progress:end -->

## Work

✅ Done · 🔨 In progress · ⏭️ Next · 🗓️ Later

| # | Work | Status | Lands in |
| --- | --- | --- | --- |
| 1 | Snapshot and restore of Codex, Claude Code, CLIProxyAPI and OpenCodex settings, with home paths tokenized | ✅ Done | `manifest.json` files and dirs, `scripts/snapshot.ps1`, `scripts/bootstrap.ps1` |
| 2 | Hidden CLIProxyAPI service task and launchers | ✅ Done | `scripts/repair-service.ps1`, `launchers/` |
| 3 | Manifest lists follow the machine both ways: `agenv save` reads npm globals, Claude and Codex plugins, MCP servers, ChatGPT connectors, Chrome, VS Code and gh extensions and every package list from the machine, and `agenv load` adds each missing entry with its owner tool and also restores the user environment, PATH entries, git config, skill packages and skill links; a manifest section neither handles fails `test/lists.test.mjs` unless its exclusion names a reason. Conda environments are read but not created, and derived artifacts are not re-derived | ✅ Done | `src/lists.mjs` |
| 4 | Hourly omo shim repair task | ✅ Done | `scripts/repair-omo-shim-task.ps1` |
| 5 | Supported-program registry rendered as the README tables, checked against the manifest | ✅ Done | `support.json`, `docs/SUPPORT-MATRIX.md`, `scripts/support-table.mjs` |
| 6 | Deterministic save, load and init: one script per skill, ssotize-local link types recorded and restored, empty-home restore test | 🔨 In progress | `skills/save`, `skills/load`, `skills/init`, `scripts/` |
| 7 | MCP servers and ChatGPT connectors as manifest lists; connectors are recorded and reconnected by a person | 🔨 In progress | `manifest.json`, `scripts/snapshot.ps1` |
| 8 | Local model runners (Ollama model list, `OLLAMA_*` variables, LM Studio settings) and CLI tool configs (gh and its extensions, Vercel, AWS, gcloud) | 🔨 In progress | `support.json`, `manifest.json` |
| 9 | Claude's `~/.claude.json` MCP block, extracted apart from its account and session state | ⏭️ Next | `scripts/snapshot.ps1` |
| 10 | One adapter per program: detect, capture, restore and verify together, and `support.json` generated from the adapters | ⏭️ Next | `scripts/adapters/` |
| 11 | Chrome extension list for the working profile, and Aside settings that are not account state | ⏭️ Next | `manifest.json` |
| 12 | Preferences of the game engines and creative tools installed here: Unity, Unreal Engine, Godot, GameMaker, Visual Studio, Photoshop, Illustrator | ⏭️ Next | `manifest.json` files |
| 13 | macOS terminals and shells (Ghostty, iTerm2, tmux, cmux, Zsh, Bash, Starship) before the first Mac restore | 🗓️ Later | `manifest.json` files with a macOS flag |
| 14 | A real macOS and Linux restore, recorded in platform coverage | 🗓️ Later | `docs/CONTRACT.md` |
| 15 | Planned programs move up once installed with state worth carrying | 🗓️ Later | `support.json` |
