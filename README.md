# show-me-the-env

`agenv` saves the agent and coding environment of one machine (the tools a person relies on and their settings files) into a folder they keep in git, and restores it on another machine. Every change is shown first as a plan with a digest, and nothing is written until the person approves that exact digest.

Status: versioned from its first commit, with a tag and a GitHub Release for every version, and published to npm with provenance from the first npm release on; the commands below may still change. This page states only what has been run and checked; [references/support.md](references/support.md) holds the support state of every tool and platform.

![The agenv window on the This machine view, showing the profile folder and Secrets: not included](references/window.jpg)

The capture above is the window as `agenv ui` draws it with its default settings, where secrets are left out of save and load. It is produced and checked by `node scripts/qa.mjs --case release-docs --variant happy`, which also starts the window and reads the same state back from it.

## Platforms

| Platform | State |
| --- | --- |
| Windows 11 x64 | verified on a clean guest restored from its base snapshot (Windows 11 Enterprise evaluation, build 26300) |
| Linux x64 | verified on a clean guest restored from its base snapshot (Ubuntu 24.04.5 LTS); the native binary needs the `libatomic1` package first |
| macOS | unverified: macOS may only be virtualized on Apple hardware under Apple's license, and the validation lab is Hyper-V on a Windows host, so no macOS guest exists |

Verified here means each of these journeys passed on both guests from the installed release candidate, with no Node, Git or checkout on the guest: init, save, load, update from an older candidate, a repeated load that changes nothing, a refused approval, a follow conflict and a contribution preview (`node scripts/qa.mjs --case journey-<name> --live <guest>`).

## Install

With Node 22 or newer, `npx show-me-the-env doctor --gaps` runs `agenv` without installing it, and `npm install -g show-me-the-env` puts `agenv` on your PATH. [references/install.md](references/install.md) is the one place that says how to get `agenv`, the native binaries included.

## Quickstart

```sh
agenv doctor --gaps
agenv init --data-root ~/my-env --select codex
agenv save --data-root ~/my-env
agenv save --data-root ~/my-env --approve <digest>
agenv load --data-root ~/my-env
agenv load --data-root ~/my-env --approve <digest>
agenv ui --data-root ~/my-env
```

1. `doctor --gaps` lists every tool `agenv` knows and what it finds on this machine. It changes nothing.
2. `init --data-root <folder>` creates `manifest.json` there. `--select <ids>` records tools from that list together with the settings files `agenv` knows for them; for `codex` that includes `~/.codex/config.toml`.
3. `save` prints what it would write into the folder and a digest, and exits 3. Run it again with `--approve <digest>` to write exactly that. When nothing differs it says so and exits 0, and there is nothing to approve.
4. Keep a folder you named with `--data-root` in git yourself. Without `--data-root` or `AGENV_DATA_ROOT`, `save` uses the snapshot repository `~/.agenv` (`save --create` makes it, private on GitHub) and commits and pushes each approved save itself, staging only the paths it wrote. On the other machine, `load` prints the plan for that machine and its digest, and `--approve <digest>` applies it. A digest from an older plan is refused with exit 3 and nothing is written.
5. `ui` opens the same steps in a window served on 127.0.0.1.

Each line is run, with Codex and one Codex settings file in the first home and a second home without the settings file standing in for the other machine, by `node scripts/qa.mjs --case release-docs --variant happy` in an empty home, by the package's own `bin/agenv.mjs` or, with `--param rc=<candidate folder>`, by a release candidate's binary.

## Commands

| Command | What it does |
| --- | --- |
| `init` | Starts a profile in `--data-root`, or lists missing prerequisites when none is given |
| `save` | Shows what would be saved from this machine; `--approve <digest>` writes it |
| `load` | Shows what this machine lacks from the profile; `--approve <digest>` applies it |
| `doctor` | Reports tools, orphaned installers, commit signing and pending saves; changes nothing |
| `catalog` | Lists the creator profiles `agenv` ships, with what each installs and the permissions it asks for |
| `adopt` | Shows what adopting a catalog profile would change; `--approve <digest>` applies it |
| `follow` | Checks an adopted profile for a newer revision; a setting you changed since is kept and reported as a conflict (exit 4) |
| `contribute` | Drafts an issue or pull request from a finding with home paths and tokens redacted; only `--send <id> --approve <preview>` sends it |
| `ignored` | Copies the ledgers, evidence and notes your repositories ignore into your private profile, and puts them back on another machine; see [docs/IGNORED.md](docs/IGNORED.md) |
| `ui` | Opens a local window for status, recommendations, save, load, history, profiles and contributions |
| `run` | Runs a command at your commit on another machine you can reach over SSH and keeps a receipt; see [docs/MACHINES.md](docs/MACHINES.md). With `--queue` it starts queued agent sessions on your runners whenever a slot is free there; see [docs/QUEUE.md](docs/QUEUE.md) |
| `machine` | Attaches another computer so it can take work: `bootstrap` writes its setup script and `serve` hands it over on your network for a bounded time, and `specs` and `register` read the machine and keep its row in your own register of machines; see [docs/MACHINES.md](docs/MACHINES.md) |

Exit codes: 0 done or nothing to do, 2 invalid input, 3 your approval is needed, 4 something changed since the plan, 5 a step failed, 130 cancelled.

## Secrets and private data

- Entries under `secrets/` in a profile are left out of save and load unless `--include-secrets` is given (`node scripts/qa.mjs --case save`).
- A save stops when a file it would write carries a token, a private key or a planted canary, and writes nothing (`node scripts/qa.mjs --case leak-canary`).
- A contribution draft is stored on the machine and sent nothing until `--send` with the exact preview digest (`node scripts/qa.mjs --case journey-contribution-preview`).
- The window listens on 127.0.0.1 only, requires a per-launch secret on every request and refuses requests from other origins (`node scripts/qa.mjs --case desktop-ui`).

## Measured timings

From [packaging/benchmark-decision.json](packaging/benchmark-decision.json): a full init, save and load journey over a 24-file profile, 30 runs per cohort on each clean guest. Median on Ubuntu 24.04.5 (2 vCPU) was 2647 ms cold and 2988 ms warm; on Windows 11 (4 vCPU) 7968 ms cold and 6924 ms warm. Running four independent changes at once was not faster on every cohort, so `--jobs` stays 1 by default. Launch time, memory and size of the native binary are in [references/architecture.md](references/architecture.md), measured as recorded in [packaging/architecture-decision.json](packaging/architecture-decision.json).

## Limitations

- macOS is unverified (see Platforms).
- Most tool cells are unverified or experimental; [references/support.md](references/support.md) lists them per tool, operation and platform.
- On Windows the first launch of the native binary unpacks its payload and is slower than later launches (measured in [references/architecture.md](references/architecture.md)).
- The native Linux binary needs `libatomic1`, which Ubuntu cloud images leave out.
- `load` installs a missing tool only at the version the profile pins. `init --select` pins a tool that is not installed at the version its adapter names; where an adapter names none, `init` says so, and `load` reports that install as unsupported (exit 5) until a version is added to `manifest.json`.
- There is no rollback command yet; the window's History view is read-only.
- A follow conflict is detected for tool settings a profile sets; profile files are not compared against the adopted revision.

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

## win-hooks

win-hooks, the repair for Claude Code and Codex plugin hooks that cannot run on Windows, ships from this repository as the plugin in [plugins/win-hooks](plugins/win-hooks/README.md). Its marketplace and plugin are named `show-me-the-env`:

```bash
claude plugin marketplace add LilMGenius/show-me-the-env && claude plugin install show-me-the-env@show-me-the-env
codex plugin marketplace add LilMGenius/show-me-the-env && codex plugin add show-me-the-env@show-me-the-env
```

An install made as `win-hooks@win-hooks` before the two repositories merged keeps working: the Claude Code marketplace still lists `win-hooks` for it, so it keeps updating from here, and Codex keeps running the version it installed. To move it to the new name, run `claude plugin uninstall win-hooks@win-hooks && claude plugin marketplace remove win-hooks` or `codex plugin remove win-hooks@win-hooks && codex plugin marketplace remove win-hooks`, then the line above; with both installed, every repair runs twice.

## Author and license

Created by [LilMGenius](https://github.com/LilMGenius). MIT license, as `package.json` declares.

