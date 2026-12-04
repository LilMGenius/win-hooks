// A stand-in win-hooks for tests and the win-hooks QA case: a CLI laid out as agenv ships it
// (bin/win-hooks.mjs beside the plugin's package.json) that answers status and patch like the real
// one, named to the adapter through ctx.winHooksCli, and host CLIs (claude, codex) that log the
// plugin commands they receive.
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { command } from './fake-codex.mjs';

export const VERSION = '1.18.0';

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
  const plugin = path.join(home, 'agenv', 'plugins', 'win-hooks');
  const cli = path.join(plugin, 'bin', 'win-hooks.mjs');
  mkdirSync(path.dirname(cli), { recursive: true });
  writeFileSync(cli, CLI);
  writeFileSync(path.join(plugin, 'package.json'), JSON.stringify({ name: '@lilmgenius/win-hooks', version: VERSION }));
  command(tools, 'claude', HOST('claude'));
  command(tools, 'codex', HOST('codex'));
  const base = Object.fromEntries(Object.entries(process.env).filter(([k]) => k.toUpperCase() !== 'PATH'));
  const log = path.join(home, 'calls.log');
  const env = { ...base, PATH: tools + path.delimiter + path.dirname(process.execPath), FAKE_HOME: home, FAKE_LOG: log, FAKE_HOOKS_STATE: path.join(home, 'hooks-state'), ...extra };
  // freshWhich answers nothing, so no step can reach a command on the person's own PATH.
  const ctx = { env, platform: process.platform, arch: process.arch, home, winHooksCli: cli, freshWhich: async () => null };
  const calls = () => (existsSync(log) ? readFileSync(log, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l)) : []);
  return { home, env, cli, ctx, calls };
}

