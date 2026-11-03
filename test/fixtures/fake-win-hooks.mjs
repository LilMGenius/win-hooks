// A stand-in win-hooks for tests and the win-hooks QA case: a stand-in npm whose install -g lays
// out @lilmgenius/win-hooks the way npm does (a batch shim or link in the global bin, the package
// with its package.json and bin/win-hooks.mjs), a CLI that answers status and patch like the real
// one, and host CLIs (claude, codex) that log the plugin commands they receive.
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { launchCommand, whichAll } from '../../src/adapters.mjs';
import { run } from '../../src/runtime.mjs';
import { command } from './fake-codex.mjs';

const win = process.platform === 'win32';

// ES module, as the real bin/win-hooks.mjs is.
export const CLI = String.raw`
import fs from 'node:fs';
const a = process.argv.slice(2);
const state = process.env.FAKE_HOOKS_STATE;
const healthy = () => !fs.existsSync(state) || fs.readFileSync(state, 'utf8') === 'healthy';
if (a[0] === 'patch') { fs.appendFileSync(process.env.FAKE_LOG, JSON.stringify(['win-hooks', ...a]) + '\n'); if (!process.env.FAKE_PATCH_FAILS) fs.writeFileSync(state, 'healthy'); }
if (a[0] === 'status' || a[0] === 'patch') {
  const line = healthy() ? '  healthy - every hook is Windows-compatible' : '  1 hook(s) need repair';
  console.log('# Claude Code - 5 hook file(s) scanned\n' + line + '\n\n# Codex - 52 hook file(s) scanned\n' + line);
  process.exit(0);
}
process.exit(9);
`;

export const NPM = String.raw`
const fs = require('fs'), path = require('path');
const a = process.argv.slice(2);
fs.appendFileSync(process.env.FAKE_LOG, JSON.stringify(['npm', ...a]) + '\n');
const prefix = process.env.FAKE_PREFIX;
if (a[0] === 'prefix') { console.log(prefix); process.exit(0); }
if (a[0] === 'install') {
  const version = a[2].split('@').pop();
  const root = path.join(prefix, 'node_modules', '@lilmgenius', 'win-hooks');
  fs.mkdirSync(path.join(root, 'bin'), { recursive: true });
  fs.writeFileSync(path.join(root, 'package.json'), JSON.stringify({ name: '@lilmgenius/win-hooks', version }));
  fs.writeFileSync(path.join(root, 'bin', 'win-hooks.mjs'), fs.readFileSync(process.env.FAKE_CLI_SRC, 'utf8'));
  if (process.platform === 'win32') fs.writeFileSync(path.join(prefix, 'win-hooks.cmd'), '@"%dp0%\\node_modules\\@lilmgenius\\win-hooks\\bin\\win-hooks.mjs" %*\r\n');
  else { fs.mkdirSync(path.join(prefix, 'bin'), { recursive: true }); fs.symlinkSync(path.join(root, 'bin', 'win-hooks.mjs'), path.join(prefix, 'bin', 'win-hooks')); }
  process.exit(0);
}
process.exit(9);
`;

// A host CLI logs each call, and switching the plugin on writes it where the real host does.
const HOST = (name) => [
  "const fs = require('fs'), path = require('path'); const a = process.argv.slice(2)",
  "fs.appendFileSync(process.env.FAKE_LOG, JSON.stringify(['" + name + "', ...a]) + '\\n')",
  name === 'claude'
    ? "if (a[1] === 'install') { const d = path.join(process.env.FAKE_HOME, '.claude'); fs.mkdirSync(d, { recursive: true }); fs.writeFileSync(path.join(d, 'settings.json'), JSON.stringify({ enabledPlugins: { [a[2]]: true } })) }"
    : "if (a[1] === 'add') { const d = path.join(process.env.FAKE_HOME, '.codex'); fs.mkdirSync(d, { recursive: true }); fs.appendFileSync(path.join(d, 'config.toml'), '\\n[plugins.\\\"' + a[2] + '\\\"]\\nenabled = true\\n') }",
].join('\n');

export function machine(home, extra = {}) {
  const tools = path.join(home, 'tools');
  const prefix = path.join(home, 'npm-global');
  const cli = path.join(home, 'win-hooks-src.cjs');
  writeFileSync(cli, CLI);
  command(tools, 'npm', NPM);
  command(tools, 'claude', HOST('claude'));
  command(tools, 'codex', HOST('codex'));
  const base = Object.fromEntries(Object.entries(process.env).filter(([k]) => k.toUpperCase() !== 'PATH'));
  const log = path.join(home, 'calls.log');
  const env = { ...base, PATH: tools + path.delimiter + path.dirname(process.execPath), FAKE_HOME: home, FAKE_LOG: log, FAKE_PREFIX: prefix, FAKE_CLI_SRC: cli, FAKE_HOOKS_STATE: path.join(home, 'hooks-state'), ...extra };
  const bin = win ? prefix : path.join(prefix, 'bin');
  const freshLaunch = async (cmd, args = ['--version']) => {
    const [file] = await whichAll(cmd, { env: { PATH: bin, PATHEXT: '.CMD;.EXE' }, platform: process.platform });
    if (!file) return { status: 'failed', reason: 'a fresh launch does not find ' + cmd };
    const l = await launchCommand(file, args, { env });
    const r = await run({ executable: l.executable, args: l.args, env });
    return { status: r.status === 'satisfied' ? 'satisfied' : 'failed', selected: file, versionText: r.stdout.text, reason: 'exit ' + r.exit };
  };
  const added = [];
  const freshWhich = async (cmd) => (await whichAll(cmd, { env: { PATH: bin, PATHEXT: '.CMD;.EXE' }, platform: process.platform }))[0] ?? null;
  const ctx = { env, platform: process.platform, arch: process.arch, home, freshLaunch, freshWhich, addToPath: async (d) => { added.push(d); return { changed: true }; } };
  const calls = () => (existsSync(log) ? readFileSync(log, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l)) : []);
  return { home, env, prefix, bin, ctx, added, calls, onPath: () => ({ ...ctx, env: { ...env, PATH: bin + path.delimiter + env.PATH } }) };
}

