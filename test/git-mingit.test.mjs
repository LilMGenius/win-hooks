import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRegistry } from '../src/adapters.mjs';
import { builtinRegistry } from '../src/inventory.mjs';
import { declarationFor, lifecycleAdapter, planTools, route, unsupported } from '../src/lifecycle.mjs';

const tmp = (t) => { const d = mkdtempSync(path.join(os.tmpdir(), 'agenv-git-')); t.after(() => rmSync(d, { recursive: true, force: true })); return d; };

// Measured 2026-11-03 on the clean Windows guest: lazycodex needs git, which a clean Windows has
// not, and git had no version agenv could install, so the whole load stopped with exit 2.
test('a clean Windows gets git as MinGit at a pinned version, checked against the release digest', async (t) => {
  const git = (await builtinRegistry()).get('git');
  assert.equal(git.defaultVersion, '2.56.0.4');
  const home = tmp(t);
  const steps = declarationFor(git, 'install', 'win32').plan({ platform: 'win32', arch: 'x64', home, installRoot: path.join(home, 'tools'), env: { SystemRoot: 'C:\\Windows' } }, { version: '2.56.0.4' });
  assert.deepEqual([steps[0].fetch.url, steps[0].fetch.sha256], ['https://github.com/git-for-windows/git/releases/download/v2.56.0.windows.4/MinGit-2.56.0.4-64-bit.zip', 'e3bf78351fe777fba47ddee5950082f8a98bb0f02604fdc7ba3ee2cb68ffa877']);
  assert.deepEqual(steps.at(-1), { pathAdd: path.join(home, 'tools', 'git', 'v2.56.0.4', 'cmd') });
});

test('a prerequisite with no version anywhere is blocked with its reason, and the load still plans', async (t) => {
  const SRC = 'https://example.invalid/x';
  const no = unsupported('fixture', SRC);
  const ops = (r) => ({ install: r, update: r, configure: no, repair: no, auth: no, service: no, uninstall: no });
  const any = route({ os: ['windows', 'macos', 'linux'], source: SRC, plan: () => [] });
  const pre = lifecycleAdapter({ id: 'pre', commands: ['pre'], sources: [SRC], defaultVersion: null, detect: async () => ({ id: 'pre', installed: false }), operations: ops(any) });
  const tool = lifecycleAdapter({ id: 'tool', commands: ['tool'], sources: [SRC], detect: async () => ({ id: 'tool', installed: false }), operations: ops(route({ os: ['windows', 'macos', 'linux'], requires: ['pre'], source: SRC, plan: () => [] })) });
  const entries = await planTools({ registry: createRegistry([pre, tool]), profile: { tools: [{ id: 'tool', version: '1.0.0' }] }, inventory: null, ctx: { platform: process.platform, home: tmp(t), env: { PATH: '' } } });
  const by = Object.fromEntries(entries.map((e) => [e.id, e.preflight?.blocked]));
  assert.deepEqual([by.pre?.code, by.tool?.code], ['unpinned', 'blocked-behind']);
  assert.match(by.pre.reason, /needed by tool/);
});
