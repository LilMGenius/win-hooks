import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { desktop } from '../src/commands/desktop.mjs';

const tmp = (t) => { const d = mkdtempSync(path.join(os.tmpdir(), 'agenv-desktop-')); t.after(() => rmSync(d, { recursive: true, force: true })); return d; };
const listening = (port) => new Promise((resolve) => { const s = net.connect({ host: '127.0.0.1', port }, () => { s.destroy(); resolve(true); }); s.on('error', () => resolve(false)); });

// A stand-in for the native window: it reads the page address from stdin, loads the page, calls the
// API with the launch secret and with a forged one, reports, and exits as a closed window would.
const FAKE = [
  "const rl = require('readline').createInterface({ input: process.stdin });",
  "rl.once('line', async (line) => {",
  "  const url = new URL(line); const token = new URLSearchParams(url.hash.slice(1)).get('token'); const base = url.origin;",
  "  const page = await fetch(base + '/');",
  "  const api = await fetch(base + '/api/status', { headers: { authorization: 'Bearer ' + token } });",
  "  const forged = await fetch(base + '/api/status', { headers: { authorization: 'Bearer ' + 'x'.repeat(token.length) } });",
  "  require('fs').writeFileSync(process.argv[2], JSON.stringify({ argv: process.argv.slice(3), port: Number(url.port), page: page.status, api: api.status, forged: forged.status }));",
  "  console.log(JSON.stringify({ ready: true, ms: 1 }));",
  "  process.exit(0);",
  "});",
].join('\n');

test('agenv desktop serves its window through the stdin address and stops the server when the window closes', { timeout: 60_000 }, async (t) => {
  const dir = tmp(t);
  const script = path.join(dir, 'fake-shell.cjs');
  const report = path.join(dir, 'report.json');
  writeFileSync(script, FAKE);
  const m = { env: { ...process.env, AGENV_DATA_ROOT: '' }, platform: process.platform, arch: process.arch, home: dir, stateRoot: path.join(dir, 'state') };
  let printed = '';
  const out = await desktop({}, m, { shell: [process.execPath, script, report], out: { write: (s) => { printed += s; } } });
  const seen = JSON.parse((await import('node:fs')).readFileSync(report, 'utf8'));
  assert.deepEqual([out.exitCode, out.ready, seen.page, seen.api, seen.forged], [0, true, 200, 200, 401]);
  assert.match(printed, new RegExp('serving 127\\.0\\.0\\.1:' + seen.port + '\\n[^]*window is open'));
  assert.equal(printed.includes('token'), false, 'the secret is never printed');
  assert.deepEqual(seen.argv, [], 'the address and its secret never appear on the command line');
  assert.equal(await listening(seen.port), false, 'nothing listens after the window closes');
});

test('agenv desktop without its window program says where it looked and starts nothing', async (t) => {
  const dir = tmp(t);
  const m = { env: { ...process.env, AGENV_DESKTOP_SHELL: path.join(dir, 'missing-shell.exe') }, platform: process.platform, arch: process.arch, home: dir, stateRoot: path.join(dir, 'state') };
  const out = await desktop({}, m);
  assert.equal(out.exitCode, 5);
  assert.match(out.lines.join(' '), /missing-shell\.exe/);
});
