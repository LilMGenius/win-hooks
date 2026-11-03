// The route kinds the ecosystem adapters need beyond a package manager: owned-root file steps,
// declarations only a person or another owner carries, and routes that check their own postcondition.
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { applyOperation, declaredCells, lifecycleAdapter, notApplicable, planOperation, preflight, route, unsupported, userAction, userAuth } from '../src/lifecycle.mjs';

const ALL = ['windows', 'macos', 'linux'];
const detectFile = (file) => async () => ({ id: 'owned', installed: existsSync(file), executable: existsSync(file), route: null, candidates: [], ambiguities: [] });

function owned(root, extra = {}) {
  const file = path.join(root, 'versions', 'app');
  return lifecycleAdapter({
    id: 'owned', commands: ['owned'], sources: ['https://example.org/owned'], detect: detectFile(file),
    operations: {
      install: route({ os: ALL, source: 'https://example.org/owned', plan: () => [{ write: { path: file, text: 'v1\n' } }], verify: (d) => d.installed === true }),
      update: route({ os: ['windows', 'linux'], absentReason: 'agenv has no launchd entry yet', source: 'https://example.org/owned', plan: () => [{ write: { path: path.join(os.tmpdir(), 'outside-agenv-root') , text: 'x' } }] }),
      configure: notApplicable('settings are profile files load restores', 'https://example.org/owned#config'),
      repair: unsupported('upstream ships no repair', 'https://example.org/owned#repair'),
      auth: userAuth({ instruction: 'sign in with owned login', source: 'https://example.org/owned#auth' }),
      service: userAction({ os: ['windows'], instruction: 'enable the feature and reboot', source: 'https://example.org/owned#service' }),
      uninstall: route({ os: ALL, source: 'https://example.org/owned', plan: () => [], apply: async (ctx, inputs, { runSteps }) => ({ records: await runSteps([{ remove: { path: path.join(root, 'versions') } }], ctx) }) }),
      ...extra,
    },
  });
}

function tmp(t) {
  const d = mkdtempSync(path.join(os.tmpdir(), 'agenv-routes-'));
  t.after(() => rmSync(d, { recursive: true, force: true }));
  return d;
}

test('an owned-root route writes, verifies by a fresh detection and removes only inside its root', async (t) => {
  const root = tmp(t);
  const a = owned(root);
  const ctx = { platform: 'linux', installRoot: root, env: { PATH: '' } };
  const installed = await applyOperation(a, 'install', ctx, {});
  assert.equal(installed.status, 'changed', installed.summary);
  assert.equal(readFileSync(path.join(root, 'versions', 'app'), 'utf8'), 'v1\n');
  const removed = await applyOperation(a, 'uninstall', ctx, {});
  assert.equal(removed.status, 'changed', removed.summary);
  assert.equal(existsSync(path.join(root, 'versions')), false);
});

test('a step that would write outside the owned root is refused before anything runs', async (t) => {
  const root = tmp(t);
  const pf = await preflight(owned(root), 'update', { platform: 'linux', installRoot: root }, {}, { installed: false });
  assert.deepEqual([pf.status, pf.blocked?.code], ['blocked', 'outside-owned-root']);
  assert.throws(() => planOperation(owned(root), 'install', { platform: 'linux' }, {}), /outside its owned root/);
});

test('not-applicable, needs-auth and needs-consent are reported, never run', async (t) => {
  const root = tmp(t);
  const a = owned(root);
  const ctx = { platform: 'win32', installRoot: root };
  assert.equal(planOperation(a, 'configure', ctx).status, 'not-applicable');
  assert.equal((await preflight(a, 'configure', ctx)).blocked.code, 'not-applicable');
  assert.equal((await applyOperation(a, 'auth', ctx)).status, 'needs-auth');
  assert.equal((await applyOperation(a, 'service', ctx)).status, 'needs-consent');
  assert.equal((await applyOperation(a, 'service', { ...ctx, platform: 'linux' })).status, 'unsupported');
});

test('a route whose apply reports a conflict keeps that result, and a failed postcondition is a failure', async (t) => {
  const root = tmp(t);
  const conflict = owned(root, { repair: route({ os: ALL, source: 'https://example.org/owned', plan: () => [], apply: async () => ({ status: 'conflict', summary: 'port held by pid 7' }) }) });
  assert.deepEqual(await applyOperation(conflict, 'repair', { platform: 'linux', installRoot: root }), { records: [], status: 'conflict', summary: 'port held by pid 7' });
  const lying = owned(root, { repair: route({ os: ALL, source: 'https://example.org/owned', plan: () => [], verify: () => false }) });
  assert.equal((await applyOperation(lying, 'repair', { platform: 'linux', installRoot: root })).code, 'postcondition');
});

test('declared cells close what the declarations close and name the gap agenv owns', (t) => {
  const cells = declaredCells(owned(tmp(t)));
  const at = (op, o) => cells.find((c) => c.operation === op && c.os === o);
  assert.equal(at('configure', 'linux').status, 'not-applicable');
  assert.equal(at('repair', 'macos').status, 'unsupported');
  assert.equal(at('update', 'macos').reason, 'agenv has no launchd entry yet');
  assert.equal(at('update', 'linux'), undefined);
  assert.equal(at('auth', 'windows').status, 'unverified');
  assert.equal(at('service', 'windows').status, 'unverified');
  assert.equal(at('service', 'linux').status, 'unsupported');
});
