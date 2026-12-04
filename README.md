# show-me-the-env

### Show me the env: `agenv` shows what your AI coding environment is made of, keeps it in a git repository you own, and brings it back on the next machine.

`agenv` sets up a new Windows or Linux machine with the agent CLIs, settings, plugins and skills your last one had. Every change is shown first as a plan with a short hash, its digest, and nothing is written until you approve that digest.

Status: 0.x and still changing; every version is tagged, released and published to npm as `show-me-the-env`, verified on fresh Windows 11 and Ubuntu 24.04 virtual machines, not yet verified on macOS.

![The agenv window on the This machine view, showing the profile folder and Secrets: not included](references/window.jpg)

The capture is the window `agenv ui` opens with its default settings.

## Install

```sh
npx show-me-the-env doctor --gaps
```

That runs the package's one command, `agenv`, with Node 22 or newer, and changes nothing.

- `npm install -g show-me-the-env` keeps `agenv` on your PATH for the Quickstart below.
- `npx -y skills@latest add LilMGenius/show-me-the-env --global --agent '*' --skill '*' -y` (bash or PowerShell) copies the skills below into the global skill folder of every coding agent the skills CLI finds, Claude Code and Codex among them.
- [references/install.md](references/install.md) lists the native binaries and every other route, or hand your agent `https://github.com/LilMGenius/show-me-the-env` and ask it to set this up.

## Skills

A skill is a set of instructions your coding agent loads; each of these drives `agenv` for you, so you can ask in plain words instead of typing commands.

| Skill | What it does |
| --- | --- |
| `agenv:init` | Starts a profile, or lists what this machine lacks with a suggested tool per role |
| `agenv:save` | Previews what a save would change and writes only the plan whose digest you approve |
| `agenv:load` | Brings this machine to your profile, previewing every change first |
| `agenv:contribute` | Turns what `agenv` could not install, configure or detect into an issue or pull request, sent once you approve its preview |
| `agenv:attach` | Attaches another computer you own so it can take this machine's long jobs; see [docs/MACHINES.md](docs/MACHINES.md) |
| `agenv:patch` | Repairs Claude Code and Codex plugin hooks that fail on Windows, with the [hooks below](#plugin-hooks-on-windows) |

The command is `agenv`, and its one plugin installs every skill under that name, `agenv:*`.

## Quickstart

These lines assume `npm install -g show-me-the-env`; with npx, write `npx show-me-the-env` where they say `agenv`.

```sh
agenv doctor --gaps
agenv init --data-root ~/my-env --select codex
agenv save --data-root ~/my-env
agenv save --data-root ~/my-env --approve <digest>
agenv load --data-root ~/my-env
agenv load --data-root ~/my-env --approve <digest>
agenv ui --data-root ~/my-env
```

1. `doctor --gaps` lists every tool `agenv` knows and what it finds here. `init --data-root <folder>` creates `manifest.json` there, and `--select <ids>` records the tools you name by the ids `doctor` prints, with the settings files `agenv` knows for them (for `codex`, `~/.codex/config.toml`).
2. `save` and `load` print a plan and its digest, then exit 3, which means they wait for your approval. The same command with `--approve <digest>` applies exactly that plan; a digest from an older plan is refused.
3. Keep the `--data-root` folder in git yourself and clone it on the other machine, then run the two `load` lines there. Leave `--data-root` out and `save` uses `~/.agenv` instead, committing and pushing each approved save; `save --create` makes it a private GitHub repository in your account.
4. `ui` opens the same steps in a window served on 127.0.0.1.

`agenv --help` lists every command with its options and exit codes, catalog, adopt, follow, contribute, ignored, run and machine among them. [docs/MACHINES.md](docs/MACHINES.md) explains run and machine, [docs/QUEUE.md](docs/QUEUE.md) the queued agent sessions of run, and [docs/IGNORED.md](docs/IGNORED.md) ignored.

## Supported programs

✅ Full: settings and lists are saved, restored and checked against the machine. 🟡 Partial: some of the program's state is saved. 👀 Detected: found on the maintainer's reference machine, nothing saved yet. 🗓️ Planned: not built yet. A blank cell is zero. Each category links to its rows in [the support matrix](docs/SUPPORT-MATRIX.md), and [references/support.md](references/support.md) says which operations a fresh machine verified on each platform.

<!-- support-summary:start -->

| Category | ✅ Full | 🟡 Partial | 👀 Detected | 🗓️ Planned |
| --- | ---: | ---: | ---: | ---: |
| [Agent CLI](docs/SUPPORT-MATRIX.md#agent-cli) | 2 | 7 | 2 | 8 |
| [AI desktop app](docs/SUPPORT-MATRIX.md#ai-desktop-app) | 1 |  | 1 | 5 |
| [Proxy](docs/SUPPORT-MATRIX.md#proxy) | 2 |  |  | 1 |
| [Local model runner](docs/SUPPORT-MATRIX.md#local-model-runner) |  |  |  | 9 |
| [Editor agent extension](docs/SUPPORT-MATRIX.md#editor-agent-extension) | 2 |  |  | 5 |
| [IDE](docs/SUPPORT-MATRIX.md#ide) | 1 | 1 | 2 | 8 |
| [Agent workspace](docs/SUPPORT-MATRIX.md#agent-workspace) |  |  |  | 2 |
| [Editor](docs/SUPPORT-MATRIX.md#editor) |  |  | 3 | 5 |
| [Terminal](docs/SUPPORT-MATRIX.md#terminal) | 1 |  |  | 10 |
| [Shell and prompt](docs/SUPPORT-MATRIX.md#shell-and-prompt) | 1 |  |  | 7 |
| [Runtime and package manager](docs/SUPPORT-MATRIX.md#runtime-and-package-manager) | 4 | 1 | 7 | 10 |
| [Tooling](docs/SUPPORT-MATRIX.md#tooling) | 2 | 2 | 6 | 13 |
| [Cloud CLI](docs/SUPPORT-MATRIX.md#cloud-cli) |  | 1 |  | 10 |
| [Secret manager](docs/SUPPORT-MATRIX.md#secret-manager) |  |  |  | 2 |
| [API and database client](docs/SUPPORT-MATRIX.md#api-and-database-client) |  |  |  | 7 |
| [Browser](docs/SUPPORT-MATRIX.md#browser) |  |  | 4 | 6 |
| [Collaboration](docs/SUPPORT-MATRIX.md#collaboration) |  | 2 | 1 | 2 |
| [Desktop utility](docs/SUPPORT-MATRIX.md#desktop-utility) |  |  | 1 | 5 |
| [Creative tool](docs/SUPPORT-MATRIX.md#creative-tool) |  | 1 | 2 | 2 |
| [Game engine](docs/SUPPORT-MATRIX.md#game-engine) |  |  | 5 | 1 |

<!-- support-summary:end -->

| Platform | State |
| --- | --- |
| Windows 11 x64 | verified on a fresh virtual machine restored from its base snapshot (Windows 11 Enterprise evaluation, build 26300) |
| Linux x64 | verified on a fresh virtual machine restored from its base snapshot (Ubuntu 24.04.5 LTS); the native binary needs the `libatomic1` package first |
| macOS | unverified: macOS may only be virtualized on Apple hardware under Apple's license, and the validation lab is Hyper-V on a Windows host, so no macOS virtual machine exists to verify on |

Verified means init, save, load, an update, a repeated load, a refused approval, a conflict while following a catalog profile and a contribution preview each passed on both virtual machines from the installed release candidate, with no Node, Git or checkout there.

## Safe defaults

- Nothing is written until you approve the digest of the plan you saw, and every install `load` runs is an action in that plan (`node scripts/qa.mjs --case journey-denied-consent`).
- Entries under `secrets/` in a profile are left out of save and load unless `--include-secrets` is given (`node scripts/qa.mjs --case save`).
- A save stops when a file it would write carries a token, a private key or a planted test secret, and writes nothing (`node scripts/qa.mjs --case leak-canary`).
- A contribution draft stays on the machine until `--send <id> --approve <preview>` names its exact preview (`node scripts/qa.mjs --case journey-contribution-preview`).
- The window listens on 127.0.0.1 only, requires a per-launch secret on every request and refuses requests from other origins (`node scripts/qa.mjs --case desktop-ui`).

## Plugin hooks on Windows

The agenv plugin carries win-hooks, which repairs Claude Code and Codex plugin hooks that cannot run on Windows at every session start; it was published as win-hooks until that repository merged into this one, and then as the plugin show-me-the-env.

```bash
claude plugin marketplace add LilMGenius/show-me-the-env && claude plugin install agenv@show-me-the-env
codex plugin marketplace add LilMGenius/show-me-the-env && codex plugin add agenv@show-me-the-env
```

Without installing the plugin, `npx show-me-the-env win-hooks patch` checks and repairs both hosts once, from any terminal.

If you installed it as `show-me-the-env@show-me-the-env` or `win-hooks@win-hooks`, remove that install when you add this one; [plugins/win-hooks](plugins/win-hooks/README.md) says what win-hooks fixes and how to move.

## Limitations

- Most tool cells are unverified or experimental; [references/support.md](references/support.md) lists them per tool, operation and platform.
- On Windows the native binary's first launch unpacks its payload and is slower than later launches, as [references/architecture.md](references/architecture.md) measures.
- `load` installs a missing tool only at the version the profile pins. `init --select` pins a tool that is not installed at the version its adapter (the module that knows that tool) names; where the adapter names none, `init` says so and `load` reports that install as unsupported (exit 5) until `manifest.json` names a version.
- There is no rollback command yet, and while you follow a catalog profile, a conflict is found only for the tool settings that profile sets.

## Source of truth

- [manifest.json](manifest.json): the product manifest, its profile layout and the tools `agenv` knows
- [support.json](support.json): every program and its support level, rendered into [docs/SUPPORT-MATRIX.md](docs/SUPPORT-MATRIX.md) and the table above
- [references/support.md](references/support.md): verified, experimental and unsupported cells per adapter and platform
- [references/install.md](references/install.md): every way to get `agenv`
- [docs/CONTRACT.md](docs/CONTRACT.md): the restore, snapshot and verification procedure
- [docs/ROADMAP.md](docs/ROADMAP.md): restore levels, coverage, milestones and how adoption is counted
- [test/cases/release-docs.mjs](test/cases/release-docs.mjs): runs this page's Quickstart in an empty home and retakes the capture (`node scripts/qa.mjs --case release-docs --variant happy`, or on a release candidate's binary with `--param rc=<candidate folder>`); the journeys behind "verified" run with `node scripts/qa.mjs --case journey-<name> --live <guest>`
- [AGENTS.md](AGENTS.md): the contract for agents working in this repository

## Author and license

Created by [LilMGenius](https://github.com/LilMGenius). [MIT](LICENSE).

