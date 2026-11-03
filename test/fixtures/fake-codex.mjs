// A stand-in Codex CLI for tests and the codex QA case: a script named codex (an npm batch shim on
// Windows, a shebang script elsewhere) that answers --version, login status and sandbox the way
// codex-cli does, steered by environment variables, and a stand-in npm whose install -g puts it
// into a global prefix only a simulated fresh launch sees.
import { chmodSync, mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { launchCommand, whichAll } from '../../src/adapters.mjs';
import { run } from '../../src/runtime.mjs';

const win = process.platform === 'win32';

export const CODEX = String.raw`
const a = process.argv.slice(2);
if (a[0] === '--version') { console.log('codex-cli ' + (process.env.FAKE_CODEX_VERSION || '0.166.0')); process.exit(0); }
if (a[0] === 'login' && a[1] === 'status') { if (process.env.FAKE_LOGGED_IN === '1') { console.log('Logged in using ChatGPT'); process.exit(0); } console.error('Not logged in'); process.exit(1); }
if (a[0] === 'sandbox') { if (process.env.FAKE_SANDBOX === 'deny') { console.error('Error: CreateProcessAsUserW failed: 2'); process.exit(1); } console.log('agenv-sandbox-ok'); process.exit(0); }
process.exit(9);
`;

export const NPM = String.raw`
const fs = require('fs'), path = require('path');
const a = process.argv.slice(2);
fs.appendFileSync(process.env.FAKE_LOG, JSON.stringify(a) + '\n');
const prefix = process.env.FAKE_PREFIX;
if (a[0] === 'prefix') { console.log(prefix); process.exit(0); }
if (a[0] === 'install') {
  const version = a[2].split('@').pop();
  const bin = process.platform === 'win32' ? prefix : path.join(prefix, 'bin');
  fs.mkdirSync(bin, { recursive: true });
  const code = fs.readFileSync(process.env.FAKE_CODEX_SRC, 'utf8').replace("process.env.FAKE_CODEX_VERSION || '0.166.0'", JSON.stringify(version));
  if (process.env.FAKE_TOUCH_CONFIG) fs.appendFileSync(process.env.FAKE_TOUCH_CONFIG, '\nmodel_provider = "other"\n');
  fs.writeFileSync(path.join(bin, 'codex.cjs'), code);
  if (process.platform === 'win32') fs.writeFileSync(path.join(bin, 'codex.cmd'), '@"%dp0%\\codex.cjs" %*\r\n');
  else { fs.writeFileSync(path.join(bin, 'codex'), '#!/usr/bin/env node\n' + code); fs.chmodSync(path.join(bin, 'codex'), 0o755); }
  process.exit(0);
}
process.exit(9);
`;

export function command(dir, name, code) {
  mkdirSync(dir, { recursive: true });
  writeFileSync(path.join(dir, name + '.cjs'), code);
  if (win) { writeFileSync(path.join(dir, name + '.cmd'), '@"%dp0%\\' + name + '.cjs" %*\r\n'); return path.join(dir, name + '.cmd'); }
  writeFileSync(path.join(dir, name), '#!/usr/bin/env node\n' + code); chmodSync(path.join(dir, name), 0o755); return path.join(dir, name);
}

// home: a disposable directory. Codex is installed nowhere until npm installs it; the fresh
// launch sees only npm's global bin.
export function machine(home, extra = {}) {
  const tools = path.join(home, 'tools');
  const prefix = path.join(home, 'npm-global');
  const src = path.join(home, 'codex-src.cjs');
  writeFileSync(src, CODEX);
  command(tools, 'npm', NPM);
  mkdirSync(path.join(home, '.codex'), { recursive: true });
  const base = Object.fromEntries(Object.entries(process.env).filter(([k]) => k.toUpperCase() !== 'PATH'));
  const env = { ...base, PATH: tools + path.delimiter + path.dirname(process.execPath), CODEX_HOME: path.join(home, '.codex'), FAKE_LOG: path.join(home, 'npm.log'), FAKE_PREFIX: prefix, FAKE_CODEX_SRC: src, ...extra };
  const bin = win ? prefix : path.join(prefix, 'bin');
  const freshLaunch = async (cmd) => {
    const [file] = await whichAll(cmd, { env: { PATH: bin, PATHEXT: '.CMD;.EXE' }, platform: process.platform });
    if (!file) return { status: 'failed', reason: 'a fresh launch does not find ' + cmd };
    const l = await launchCommand(file, ['--version'], { env });
    const r = await run({ executable: l.executable, args: l.args, env });
    return { status: 'satisfied', selected: file, versionText: r.stdout.text };
  };
  const added = [];
  const ctx = { env, platform: process.platform, arch: process.arch, home, freshLaunch, addToPath: async (d) => { added.push(d); return { changed: true }; } };
  return { home, env, prefix, bin, ctx, added };
}

