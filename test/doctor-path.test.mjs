import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { agenvOnPath } from '../src/diagnostics.mjs';
import { machine } from '../src/commands/context.mjs';
import { doctor } from '../src/commands/doctor.mjs';

// A PATH folder named agenv that holds no agenv program makes the name look installed while it resolves to nothing, so a skill that
// asks agenv --help first reads "missing" on a machine that has the engine in a checkout. doctor says so and names the fix.
const win = process.platform === 'win32';
const program = win ? 'agenv.cmd' : 'agenv';

function world(t) {
  const base = mkdtempSync(path.join(os.tmpdir(), 'agenv-pathcheck-'));
  t.after(() => rmSync(base, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }));
  const env = (...dirs) => ({ ...process.env, PATH: dirs.join(path.delimiter), Path: dirs.join(path.delimiter), AGENV_STATE_ROOT: path.join(base, 'state') });
  const dir = (...parts) => { const d = path.join(base, ...parts); mkdirSync(d, { recursive: true }); return d; };
  return { base, env, dir };
}

test('a folder named agenv on PATH with no agenv program in it is hollow, one with a program is not, and other folders are not looked at', async (t) => {
  const w = world(t);
  const hollow = w.dir('tools', 'agenv');
  const good = w.dir('good', 'agenv');
  writeFileSync(path.join(good, program), win ? '@echo off\r\n' : '#!/bin/sh\n', { mode: 0o755 });
  const other = w.dir('other', 'bin');
  const missing = path.join(w.base, 'gone', 'agenv');
  const found = await agenvOnPath({ env: w.env(hollow, good, other, missing), platform: process.platform });
  assert.deepEqual(found.hollow, [hollow]);
  assert.equal(found.resolves, true);
  const none = await agenvOnPath({ env: w.env(hollow, other), platform: process.platform });
  assert.deepEqual([none.hollow, none.resolves], [[hollow], false]);
});

test('doctor turns a hollow agenv folder on PATH into a problem that names the folder and the fix, and a clean PATH into none', async (t) => {
  const w = world(t);
  const hollow = w.dir('tools', 'agenv');
  const m = (env) => ({ ...machine({ 'state-root': path.join(w.base, 'state') }, env), env });
  const bad = await doctor({}, m(w.env(hollow)));
  assert.equal(bad.exitCode, 5);
  assert.ok(bad.problems.some((p) => p.includes(hollow) && /holds no agenv program/.test(p) && /references\/install\.md/.test(p)), bad.problems.join('\n'));
  const clean = await doctor({}, m(w.env(w.dir('other', 'bin'))));
  assert.ok(!clean.problems.some((p) => /holds no agenv program/.test(p)));
  assert.ok(clean.lines.some((l) => /agenv does not resolve by name/.test(l) && /npm link/.test(l)), clean.lines.join('\n'));
});
