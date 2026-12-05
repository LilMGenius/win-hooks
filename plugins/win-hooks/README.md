<div align="center">

# win-hooks

### *"Linux? Nah. WinUX!"*

**Show me the env: agenv shows what your AI coding environment is made of, keeps it in a git repository you own, and brings it back on the next machine.**

win-hooks repairs the plugin hooks that break on your Windows machine.<br>
Automatically, at every session start, and again for ones added later.

[![Windows 10/11](https://img.shields.io/badge/Windows-10%2F11-0078D4)](https://www.microsoft.com/windows)
[![Claude Code plugin](https://img.shields.io/badge/Claude%20Code-plugin-D97757)](https://docs.anthropic.com/en/docs/claude-code)
[![Codex plugin](https://img.shields.io/badge/Codex-plugin-FFFFFF)](https://developers.openai.com/codex)
[![License: MIT](https://img.shields.io/badge/License-MIT-000000)](LICENSE)

</div>

---

## Install

Pick your tool and paste one line.

**Claude Code**

```bash
claude plugin marketplace add LilMGenius/show-me-the-env && claude plugin install agenv@show-me-the-env
```

**Codex**

```bash
codex plugin marketplace add LilMGenius/show-me-the-env && codex plugin add agenv@show-me-the-env
```

**Neither, just fix my plugins now**

```bash
npx show-me-the-env win-hooks
```

That's the whole setup. No config, no flags, nothing to remember.

win-hooks ships inside agenv's plugin, so one install carries its hooks and every agenv skill. Installed it earlier as `show-me-the-env@show-me-the-env` or `win-hooks@win-hooks`? That install keeps running the version it has and gets no updates. Remove it when you add the line above (`claude plugin uninstall show-me-the-env@show-me-the-env` or `codex plugin remove show-me-the-env@show-me-the-env`, and for the oldest name `claude plugin uninstall win-hooks@win-hooks && claude plugin marketplace remove win-hooks` or `codex plugin remove win-hooks@win-hooks && codex plugin marketplace remove win-hooks`), or every repair runs twice. Sessions still open from the removed install keep working: win-hooks restores the folder they run from.

You need Windows 10/11. Node.js already comes with Claude Code and Codex, and [Git for Windows](https://git-scm.com/download/win) is needed only for plugins whose hooks are shell scripts.

### Keep loaded plugin paths available across updates

On Windows, run `npx show-me-the-env win-hooks install-watch` once in the Windows account that runs the agents. The hidden `agenv-win-hooks-watch` task starts immediately and at sign-in. It runs outside the plugin cache, preserves observed Codex hook bundles, and restores retired paths when the cache removes them. Its repair log is `~/.codex/win-hooks/root-watch.log`. Run the installer again after updating agenv to update the watcher itself. To stop and remove the task, use `schtasks /End /TN agenv-win-hooks-watch` and `schtasks /Delete /TN agenv-win-hooks-watch`.

## What it fixes

You installed a plugin. It works fine for everyone on a Mac. On your machine it greets you with red text every time you open a session.

| The error you see | What was wrong |
|---|---|
| `check.sh: No such file or directory` | Windows can't run a `.sh` script directly |
| `semgrep: command not found` | The plugin expects a Unix tool you don't have |
| `'node' is not recognized` | Works in Git Bash, invisible to the process that launches hooks |
| `Python was not found; ... Microsoft Store` | Windows' fake `python3` placeholder shadowing your real one |
| `JSON Parse error: Unrecognized token` | An invisible byte (BOM) at the top of a config file |
| `Cannot find module 'C:\Users...'` | Backslashes in a path getting eaten before the hook runs |
| `hook exited with code 1` on every hook, in a Codex session that was fine an hour ago | Another Codex window updated the plugin and deleted the version this session was running |
| win-hooks' own hooks fail in sessions opened before its update, and `patch` says healthy | The update removed the version those sessions run from; win-hooks now remembers it and puts it back |
| `SKILL.md: failed to read file (os error 2)` for a skill, in a session opened before a skill install | The installer deleted the skill folder that session listed; win-hooks remembers the folder and links it to the same skill installed elsewhere |
| `hook exited with code 1` on every prompt, from a hook you wrote in `~/.codex/hooks.json` that starts with a quoted path | Codex runs it through PowerShell, which cannot start a program from a quoted path; win-hooks rewrites its Windows command, and you trust the file again in `/hooks` |

None of that is your fault. Almost every plugin is written and tested on macOS or Linux, so its hooks assume Unix tools that Windows does not have.

It also repairs the damage no error message shows you: CRLF line endings, a `hooks.json` no parser will read, and the patched hook entries themselves - one that went missing, one that calls an interpreter on itself, one aimed at a target that is gone, and files an older win-hooks left behind.

## How it stays fixed

win-hooks repairs your plugins at every session start, including ones you install later, ones that break again after an update, and ones an older win-hooks left behind. Repairs are written next to the original file, never on top of it, and anything already working is left alone.

Codex can remove old version folders when it installs a new release, even while open sessions still name those paths. On Windows, the next win-hooks SessionStart or local `agenv run --queue --watch` pass restores recorded roots as real copies. The watcher does not depend on a hook from the removed version. Each host's `win-hooks/root` points to its real agenv install, not a restored copy. A retired root is eligible for cleanup after seven days only if no running host process could still use it. A standalone install on a machine with no watcher is repaired on the next surviving hook, not during the install itself.

At the start of a session it says so in one line, so you can tell a clean run from a hook that never fired. To look closer:

| Command | What it does |
|---|---|
| `/agenv:patch` | Checks every plugin, shows what it found, repairs anything broken |
| `npx show-me-the-env win-hooks patch` | The same, from any terminal |

## Privacy

win-hooks runs entirely on your machine and sends nothing anywhere. No telemetry, no network calls, no account. Outside the plugin cache it may back up and repair your hook settings and writes a short local run log. The optional scheduled watcher keeps its own launcher and local copies of observed hook bundles outside the cache.

## License

[MIT](LICENSE). See the [architecture map](AGENTS.md#architecture) and [catalogue of failure modes](AGENTS.md#known-edge-cases--scenarios).
