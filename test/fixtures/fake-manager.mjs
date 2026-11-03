// A package manager and a tool that exist only for tests: fakemgr logs each call and "installs"
// faketool into a directory only a simulated fresh launch can see, so the lifecycle's real code
// (preflight, argv steps, the fresh-launch postcondition) runs end to end without touching the
// machine. Used by test/lifecycle.test.mjs and the prerequisites QA case.
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { commandAdapter, launchCommand, whichAll } from '../../src/adapters.mjs';
import { lifecycleAdapter, route, unsupported } from '../../src/lifecycle.mjs';
import { run } from '../../src/runtime.mjs';

const win = process.platform === 'win32';

// A command on PATH backed by a CommonJS script: an npm-style batch shim on Windows, a node
// script with a shebang elsewhere, so it starts the way a real tool on that OS would.
export function fakeCommand(dir, name, code) {
  mkdirSync(dir, { recursive: true });
  writeFileSync(path.join(dir, name + '.cjs'), code);
  if (win) writeFileSync(path.join(dir, name + '.cmd'), '@"%dp0%\\' + name + '.cjs" %*\r\n');
  else { writeFileSync(path.join(dir, name), '#!/usr/bin/env node\n' + code); chmodSync(path.join(dir, name), 0o755); }
}

// The fake manager logs every call; "install <name>" puts that tool, printing the requested
// version, into a directory only a fresh launch sees; FAKE_DENY makes it fail the way an
// unelevated run does.
export const MANAGER = String.raw`
const fs = require('fs'); const path = require('path');
fs.appendFileSync(process.env.FAKE_LOG, JSON.stringify(process.argv.slice(2)) + '\n');
if (process.env.FAKE_DENY) { console.error('Access is denied.'); process.exit(5); }
const name = process.argv[3];
const v = process.argv[process.argv.indexOf('--version') + 1];
const code = 'console.log("' + name + ' version ' + (process.env.FAKE_SHIP || v) + '")';
const dir = process.env.FAKE_TOOL_DIR; fs.mkdirSync(dir, { recursive: true });
fs.writeFileSync(path.join(dir, name + '.cjs'), code);
if (process.platform === 'win32') fs.writeFileSync(path.join(dir, name + '.cmd'), '@"%dp0%\\' + name + '.cjs" %*\r\n');
else { fs.writeFileSync(path.join(dir, name), '#!/usr/bin/env node\n' + code); fs.chmodSync(path.join(dir, name), 0o755); }
`;

const SRC = 'https://example.invalid/faketool/install';
export function fakeAdapter({ id = 'faketool', requires = [], owner = null } = {}) {
  const all = ['windows', 'macos', 'linux'];
  const via = (verb) => route({ os: all, manager: 'fakemgr', owner, pin: 'exact', requires, permissions: ['network'], source: SRC, plan: (ctx, { version }) => [{ run: ['fakemgr', verb, id, '--version', version] }] });
  return lifecycleAdapter({
    id,
    commands: [id],
    defaultVersion: '1.0.0',
    detect: commandAdapter({ id, commands: [id] }).detect,
    sources: [SRC],
    operations: {
      install: via('install'),
      update: via('upgrade'),
      configure: unsupported('fixture', SRC), repair: unsupported('fixture', SRC), auth: unsupported('fixture', SRC), service: unsupported('fixture', SRC), uninstall: unsupported('fixture', SRC),
    },
  });
}

export function world(root, extra = {}) {
  const bin = path.join(root, 'bin');
  const fresh = path.join(root, 'fresh');
  const log = path.join(root, 'manager.log');
  fakeCommand(bin, 'fakemgr', MANAGER);
  // Windows spells the variable Path; a second PATH key beside it would be ignored.
  const base = Object.fromEntries(Object.entries(process.env).filter(([k]) => k.toUpperCase() !== 'PATH'));
  const env = { ...base, PATH: bin + path.delimiter + path.dirname(process.execPath), FAKE_LOG: log, FAKE_TOOL_DIR: fresh, ...extra };
  // A fresh launch resolves from a PATH this process does not have: the fresh directory only.
  const freshLaunch = async (command) => {
    const [file] = await whichAll(command, { env: { PATH: fresh, PATHEXT: env.PATHEXT }, platform: process.platform });
    if (!file) return { status: 'failed', reason: 'a fresh launch does not find ' + command };
    const l = await launchCommand(file, ['--version'], { env });
    const r = await run({ executable: l.executable, args: l.args, env });
    return { status: 'satisfied', selected: file, versionText: r.stdout.text };
  };
  const ctx = { env, platform: process.platform, arch: process.arch, home: root, freshLaunch };
  const calls = () => (existsSync(log) ? readFileSync(log, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l)) : []);
  return { root, bin, fresh, ctx, calls };
}


