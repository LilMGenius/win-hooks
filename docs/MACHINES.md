# Machines: attach another computer and share work with it

show-me-the-env owns three jobs for a person who has more than one computer: attach another machine so it can take work, run a repository's command on it at a given commit, and keep the receipt. A machine that takes work is a runner. This page says which form each job takes, who owns each operation, what a runner may hold and what `agenv run` answers.

## Form

Each job is weighed from the lightest rung up, and the verdict names what the rung left undone.

| Rung | What it would be | Verdict |
| --- | --- | --- |
| Nothing | Sessions work out how to reach a spare machine each time | Every session repeats the one step a person must read and paste, which is the step that fails |
| An existing tool as it is | OpenSSH on the machine, a bare repository to push to, GitLab Runner's SSH executor, a GitHub self-hosted runner | [OpenSSH Server for Windows](https://learn.microsoft.com/en-us/windows-server/administration/openssh/openssh_install_firstuse) and a bare repository are kept. [GitLab's SSH executor](https://docs.gitlab.com/runner/executors/ssh/) supports only scripts generated in Bash and is among its least supported executors. A self-hosted runner holds a registration credential, and the [OWASP cheat sheet](https://cheatsheetseries.owasp.org/cheatsheets/GitHub_Actions_Security_Cheat_Sheet.html) says the code it runs can give an attacker persistent remote access, which a machine meant to hold nothing must not allow |
| A sentence in a rule | Tell sessions to ask for a machine | Kept as the pointer to this page, which cannot do the work |
| A check | `agenv doctor` reports a machine that is unreachable or full | Reads state only, so it follows the commands below |
| A script | A command set whose steps are decided by its inputs | The form for everything below: serve, install, read, measure, run and remove are fixed steps |
| A skill | Prose for a decision | Only the judgement a command cannot make: when to attach a machine, whether it runs work or is restored as a working machine from the profile, in [skills/attach](../skills/attach/SKILL.md) |

## Commands

| Command | What it does | State |
| --- | --- | --- |
| `agenv run` | Sends the commit, runs a command in a free lane, keeps a receipt | shipped |
| `agenv run --queue` | Starts queued agent sessions on the runners whenever a slot is free there, and starts, lists and fetches one by hand; see [QUEUE.md](./QUEUE.md) | shipped |
| `agenv machine serve` | Serves the one-line bootstrap on the local subnet for a bounded time, to that subnet only | shipped |
| `agenv machine bootstrap` | Writes the script the new machine runs: SSH server, a firewall rule limited to the subnet, one public key | shipped |
| `agenv machine specs` and `register` | Reads the machine's specification (no serial number, no user name) and writes its row in the private register, changing only that row | shipped |
| `agenv machine lanes` | Runs one command in 1, 3, 6 ... lanes at once while sampling the machine, and reports the largest count measured with every job passing | shipped |
| `agenv machine browser-skill` | Sets BrowserSkill up on a machine: its command line at the one version `manifest.json` pins, its daemon as a per-user `agenv-bsk-daemon-<hash>` task, a desktop shortcut to the extension's store page, a read-back; `--print` shows the steps and runs nothing | shipped |
| `agenv machine fetch` | Brings a write session's branch home by the full commit id it reported, into `refs/agenv/handback/<12 hex>`; checks out, merges and signs nothing, and keeps nothing when the branch has moved past that id | shipped |
| `agenv machine detach` | Stops the temporary server, removes the firewall rule it opened with --open-firewall and reads back that both are gone | shipped |

## Owners

One module owns each operation, so a second place that needs it asks the owner.

| Operation | Owner |
| --- | --- |
| What a secret looks like, by file name or by text | [src/redact.mjs](../src/redact.mjs) |
| Starting a process, with input and live output | [src/runtime.mjs](../src/runtime.mjs) |
| Finding a program on PATH | [src/adapters.mjs](../src/adapters.mjs) |
| The commit a run sends, with a snapshot of uncommitted changes | [src/machines/snapshot-commit.mjs](../src/machines/snapshot-commit.mjs) |
| How a machine is reached | [src/machines/transport.mjs](../src/machines/transport.mjs) |
| The half that runs on the machine: lanes, checkout, install, command | [src/machines/runner-job.mjs](../src/machines/runner-job.mjs) |
| BrowserSkill on a machine: the steps and their pinned values (`machineKit.browserSkill` in [manifest.json](../manifest.json)) | [src/machines/browserskill.mjs](../src/machines/browserskill.mjs) |
| Taking a write session's commits home, and reading the last line of its `STATUS.md` (`DONE`, `BLOCKED` or still open) | [src/machines/handback.mjs](../src/machines/handback.mjs) |
| Sending, streaming and the receipt | [src/machines/remote-run.mjs](../src/machines/remote-run.mjs) |
| Which queued unit starts where, a pass and the watch | [src/machines/queue.mjs](../src/machines/queue.mjs) |
| The model and effort a queued unit runs on | [src/machines/model-pick.mjs](../src/machines/model-pick.mjs) |
| A runner's load, starting, listing and fetching an agent session, and its inputs | [src/machines/session.mjs](../src/machines/session.mjs) |
| The agent session on the runner and its continuations | [src/machines/session-run.mjs](../src/machines/session-run.mjs) |
| The command a person types | [src/commands/run.mjs](../src/commands/run.mjs) |

## Rules

- A runner holds no sign-in, signing key, token or secret. Its code comes from a push, its packages from public registries, and it is never restored from the profile.
- This repository names no address, user name, machine name, key path or network name of anyone's home or office. Those come from arguments, from discovery on the network, or from the register.
- The register is a private file on the person's own machine. This repository holds its shape, never a row.
- A run that would send a file shaped like a secret sends nothing and exits 2.

## agenv run

`agenv run --host <ssh host | local> --runner-root <folder> [--lanes n] <worktree> -- <command>` pushes the commit to `<runner-root>/<repository>.git` on the machine, takes a free lane, checks the commit out in `lanes/<repository>/L<k>`, installs with `npm ci` when the repository has a lock file, runs the command and prints one summary line. The lock files `lanes/L<k>.lock` are shared by every repository, so the lane count bounds the whole machine. `--host local` does the same in a folder on this machine.

| Exit | Meaning |
| --- | --- |
| the command's own, 0 or 1 | the command passed or failed |
| 2 | nothing was sent: a secret-shaped file, an unknown commit, an unreachable machine |
| 70 | the machine could not prepare the run |
| 75 | no lane came free in time |
| 124 | the time limit stopped the command |

### Before an unattended overnight run (Windows)

Immediately before starting the job, run this in PowerShell **on the machine that will do the work**, not on the machine submitting it. These commands read the current power source and the active plan; they do not change either.

```powershell
Get-Date -Format o
Add-Type -AssemblyName System.Windows.Forms -ErrorAction Stop
[System.Windows.Forms.SystemInformation]::PowerStatus.PowerLineStatus
powercfg.exe /query SCHEME_CURRENT SUB_SLEEP STANDBYIDLE
```

`Online` means AC; `Offline` means battery. Under **Sleep after**, read both *current* setting indexes (AC and DC), not the minimum or maximum. Each is a hexadecimal count of idle seconds: `0x00002a30` is 10800 s; zero means no automatic sleep from this timer, not protection against a closed lid or loss of power.

Before launch, save the output in the job's private run log with its job ID, runner, power source, AC seconds and DC seconds. Hold the job if the source is battery or unknown, either index is missing, or the AC timeout could expire during the unattended window. Ask the operator for a suitable powered runner and repeat the reading there. If the job starts, keep its actual start time or run receipt beside the reading so the order can be checked.

### The receipt

One JSON file per run, in the receipts folder under the state root (`agenv --state-root` or the product default), beside a `.log` with the full output. Keys: `tool`, `started_at`, `ended_at`, `seconds`, `worktree`, `head`, `commit`, `snapshot` (null, or `{ over, paths }` when uncommitted changes were sent), `kind`, `files`, `holder`, `concurrency`, `repo`, `command`, `install`, `runner` (`host`, `machine`, `lane`, `versions`), `phases` (`snapshot_s`, `push_s`, `wait_s`, `prepare_s`, `run_s`), the test totals `tests`, `pass`, `fail`, `cancelled`, `skipped`, `todo`, `duration_ms` (read from the spec or TAP lines the test runner prints, null when the command prints neither), `exit_code`, `error` and `log`. A test fixes the key paths and value types, so a tool that reads these receipts keeps working; a key is added, never renamed.

### The register of machines

`agenv machine register` keeps one row per machine in a JSON file the person owns (by default `secrets/machines.json` in their profile folder, or the file `--register` names). The file is an object with a `machines` list; each row has `id` (the key, a short name the person chooses) and, as read from the machine, `model`, `os`, `memoryGB`, `cpu`, `memory`, `gpu`, `storage`, `display`, `network`, `host` and `source`; the person may add `place`, `role`, `reach`, `state` and any other key, and a later reading changes only the keys it reads. A `role` containing the word leader marks the person's own machine, on which the queue starts no session ([`QUEUE.md`](./QUEUE.md#decisions), Leader). No serial number, user name or address is read. The file is never part of this repository.

### Setting up the other machine, step by step

1. On the other Windows computer nothing needs installing first. On this one, make a key pair for it (`ssh-keygen -t ed25519 -f <file>`) and give the public half to `agenv machine serve --key-file <file>.pub`.
2. It prints one line. On the other computer, open PowerShell as Administrator, on the same network, and paste it. That turns on the OpenSSH server, opens its port to the local network only, accepts that one key and turns password sign-in off.
3. Name the machine in your ssh configuration (`Host <name>`, `HostName <its address>`, `User <its user>`, `IdentityFile <the private half>`), then `agenv machine specs --host <name>` reads it and `agenv machine register --host <name> --id <short name>` keeps its row.
4. Choose a runner folder on it and send work: `agenv run --host <name> --runner-root <folder> <worktree> -- <command>`.
5. `agenv machine detach` removes the temporary server and, with `--open-firewall`, its firewall rule.

### BrowserSkill

`agenv machine browser-skill --host <name>` runs its steps over the same hop as a specification reading, as the machine's own user and without elevation: the command line at the pinned version through the project's own installer, the daemon as a task that starts at logon and now, and the shortcut. It then reads `bsk status --json` back. One step stays the owner's, once per machine, because the extension lives in their own Chrome profile: press the shortcut it placed (or open the store page it prints), add the extension and switch its connection on. Running the command again then shows the browser as connected. The version, installer address, port and names are `machineKit.browserSkill` in `manifest.json` and nowhere else.

The setup script and the runner half are for Windows machines today; another system stops with exit 70 and says so.
