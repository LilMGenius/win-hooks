// Repairs for the hook commands a person writes for every session: Claude's
// ~/.claude/settings.json and Codex's user layer.
//
// Claude dispatches these through cmd.exe, whose environment is not Git Bash's,
// and Codex through its session shell, often PowerShell. What breaks is the
// command string itself rather than a plugin's files, so the repairs rewrite
// that string and live apart from the plugin pipeline.

import { existsSync } from 'node:fs';
import { backupOnce, readJson, resolveInterpreter, writeJson } from './env.mjs';
import { eachHook } from './hosts.mjs';
import { anyShellCommand, isDispatchable } from './rules.mjs';

// CASE-20: a Windows path inside a hook command loses its backslashes to shell
// unescaping, producing MODULE_NOT_FOUND. Forward slashes survive.
const forwardSlashes = (cmd) => cmd.replace(/([A-Za-z]):\\([^\s"]*)/g, (m) => m.replace(/\\/g, '/'));

// CASE-11: a bare interpreter resolves in Git Bash but not always under
// cmd.exe. Bake in the absolute path we probed instead.
const BARE = /^(node|python3|python|npx|npm)(\s|$)/;
function absoluteInterpreter(cmd) {
  const m = cmd.match(BARE);
  if (!m) return cmd;
  const abs = resolveInterpreter(m[1]);
  return abs ? '"' + abs + '"' + cmd.slice(m[1].length) : cmd;
}

// Walk every { command } in the settings tree, applying both repairs.
function rewrite(node, path, changes) {
  if (Array.isArray(node)) {
    node.forEach((item, i) => rewrite(item, path + '[' + i + ']', changes));
    return;
  }
  if (!node || typeof node !== 'object') return;

  if (typeof node.command === 'string') {
    const slashed = forwardSlashes(node.command);
    if (slashed !== node.command) changes.push({ path, type: 'backslash_path', from: node.command, to: slashed });

    const resolved = absoluteInterpreter(slashed);
    if (resolved !== slashed) changes.push({ path, type: 'bare_command', from: slashed, to: resolved });

    node.command = resolved;
  }

  for (const [key, value] of Object.entries(node)) {
    if (key !== 'command') rewrite(value, path + '.' + key, changes);
  }
}

// Returns the changes found. With { fix: true } they are also written to disk.
export function fixSettings(file, { fix = false } = {}) {
  if (!file || !existsSync(file)) return [];
  const { ok, data } = readJson(file);
  if (!ok || !data?.hooks) return [];

  const changes = [];
  rewrite(data.hooks, 'hooks', changes);
  if (changes.length && fix) {
    backupOnce(file, '.winhooks.bak');
    writeJson(file, data);
  }
  return changes;
}

// CASE-31 in the user layer: a hook command that opens with a quoted path, which
// a PowerShell session shell rejects before the program starts. In hooks.json
// the Windows command is replaced by one every shell runs, keeping the portable
// command for macOS and Linux as the plugin lane does. A hook declared inline in
// the Codex config file is only reported, since win-hooks never writes that
// file (CASE-33). Every change to hooks.json changes the hash Codex trusted it under,
// so a repaired change carries `retrust`: Codex skips the file's hooks until the
// person trusts them again in /hooks.
export function fixUserHooks(host, { fix = false } = {}) {
  const changes = [];
  const file = host.userHooksFile;
  const { ok, data } = file && existsSync(file) ? readJson(file) : { ok: false };
  if (ok) {
    for (const { event, hook } of eachHook(data)) {
      const key = ['commandWindows', 'command_windows'].find((k) => typeof hook[k] === 'string') || 'commandWindows';
      const command = hook[key] ?? hook.command;
      if (typeof command !== 'string' || isDispatchable(command, host.dispatchers)) continue;
      const to = anyShellCommand(command);
      changes.push({ path: file + ' ' + event, type: 'quoted_command', from: command, to, retrust: file });
      hook[key] = to;
    }
  }
  if (changes.length && fix) {
    backupOnce(file, '.winhooks.bak');
    writeJson(file, data);
  }

  for (const { where, command } of host.userTomlHooks()) {
    if (isDispatchable(command, host.dispatchers)) continue;
    changes.push({ path: where, type: 'quoted_command', from: command, manual: true,
      to: 'edit by hand: commandWindows = ' + JSON.stringify(anyShellCommand(command)) });
  }
  return changes;
}
