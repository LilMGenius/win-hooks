import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs, { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRegistry } from '../src/adapters.mjs';
import { builtinRegistry, loadSupport, supportCell } from '../src/inventory.mjs';
import { applyOperation, declarationFor, planTools, preflight } from '../src/lifecycle.mjs';
import { NOT_WINDOWS, activation, activationSteps, parseStatus } from '../adapters/win-hooks/adapter.mjs';
import { machine as fakeMachine } from './fixtures/fake-win-hooks.mjs';

const win = process.platform === 'win32';
function tmp(t, label) {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'agenv-wh-' + label + '-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}
const machine = (t, extra) => fakeMachine(tmp(t, 'home'), extra);

test('a profile without win-hooks never plans it, and selecting it never activates a host', async (t) => {
  const m = machine(t);
  const real = await builtinRegistry();
  const registry = createRegistry(['win-hooks', 'node', 'git', 'claude-code', 'codex'].map((id) => real.get(id)));
  const ctx = { ...m.ctx, platform: 'win32' };
  const none = await planTools({ registry, profile: { tools: [{ id: 'git', version: '2.47.1' }] }, inventory: null, ctx });
  assert.ok(!none.some((e) => e.id === 'win-hooks'));
  const chosen = await planTools({ registry, profile: { tools: [{ id: 'win-hooks', version: '1.14.0' }] }, inventory: null, ctx });
  const ops = chosen.map((e) => e.id + ':' + e.operation);
  assert.ok(ops.includes('win-hooks:install') && !ops.some((o) => o.endsWith(':configure')), ops.join(' '));
  assert.ok(!chosen.some((e) => ['claude-code', 'codex'].includes(e.id)), 'no host is installed for it');
});

test('on macOS and Linux every win-hooks operation is unsupported with the project reason', async (t) => {
  const wh = (await builtinRegistry()).get('win-hooks');
  for (const platform of ['darwin', 'linux']) for (const op of ['install', 'update', 'configure', 'repair', 'uninstall']) {
    const pf = await preflight(wh, op, { ...machine(t).ctx, platform }, { version: '1.14.0' }, { installed: false });
    assert.deepEqual([pf.blocked?.status, pf.blocked?.reason], ['unsupported', NOT_WINDOWS], platform + ' ' + op);
  }
});

test('install runs npm at the pinned release and counts only a fresh launch of that release', { skip: !win && 'the package installs on win32 only' }, async (t) => {
  const m = machine(t);
  const wh = (await builtinRegistry()).get('win-hooks');
  const out = await applyOperation(wh, 'install', m.ctx, { version: '1.14.0' }, { observation: { installed: false } });
  assert.equal(out.status, 'changed', out.summary);
  assert.match(out.summary, /win-hooks 1\.14\.0 is found by a fresh launch/);
  assert.deepEqual(m.calls()[0], ['npm', 'install', '-g', '@lilmgenius/win-hooks@1.14.0']);
  const seen = await wh.detect(m.onPath());
  assert.deepEqual([seen.installed, seen.executable, seen.route.version, seen.hosts.claude.healthy, seen.hosts.codex.healthy], [true, true, '1.14.0', true, true]);
});

test('activation registers the plugin only with the hosts named, from this repository on both hosts, and repair calls win-hooks patch', { skip: !win && 'the package installs on win32 only' }, async (t) => {
  assert.deepEqual(activationSteps(['codex']).map((s) => s.run.join(' ')), ['codex plugin marketplace add LilMGenius/show-me-the-env', 'codex plugin add show-me-the-env@show-me-the-env']);
  assert.throws(() => activationSteps(['cursor']), /claude and codex only/);
  const m = machine(t);
  const wh = (await builtinRegistry()).get('win-hooks');
  const nobody = await applyOperation(wh, 'configure', m.ctx, { version: '1.14.0' }, { observation: { installed: true } });
  assert.equal(nobody.status, 'satisfied');
  assert.deepEqual(m.calls(), [], 'declined activation registers nothing');
  await applyOperation(wh, 'configure', m.ctx, { version: '1.14.0', hosts: ['claude'] }, { observation: { installed: true } });
  assert.deepEqual(m.calls().map((c) => c.join(' ')), ['claude plugin marketplace add LilMGenius/show-me-the-env', 'claude plugin install show-me-the-env@show-me-the-env']);
  await applyOperation(wh, 'install', m.ctx, { version: '1.14.0' }, { observation: { installed: false } });
  writeFileSync(m.env.FAKE_HOOKS_STATE, 'broken');
  const fixed = await applyOperation(wh, 'repair', m.onPath(), {}, { observation: { installed: true } });
  assert.equal(fixed.status, 'changed', fixed.summary);
  assert.ok(m.calls().some((c) => c.join(' ') === 'win-hooks patch claude codex'));
  const stuck = machine(t, { FAKE_PATCH_FAILS: '1' });
  await applyOperation(wh, 'install', stuck.ctx, { version: '1.14.0' }, { observation: { installed: false } });
  writeFileSync(stuck.env.FAKE_HOOKS_STATE, 'broken');
  const still = await applyOperation(wh, 'repair', stuck.onPath(), {}, { observation: { installed: true } });
  assert.equal(still.status, 'failed', 'a repair that leaves a host unhealthy is not a success');
});

test('a host that enabled the plugin under either name counts as activated, so agenv never installs a second copy', (t) => {
  const home = tmp(t, 'activation');
  assert.deepEqual(activation({ home, env: {} }), { claude: false, codex: false }, 'no settings: nothing enabled');
  fs.mkdirSync(path.join(home, '.claude'), { recursive: true });
  fs.mkdirSync(path.join(home, '.codex'), { recursive: true });
  writeFileSync(path.join(home, '.claude', 'settings.json'), JSON.stringify({ enabledPlugins: { 'win-hooks@win-hooks': true } }));
  writeFileSync(path.join(home, '.codex', 'config.toml'), '[plugins."show-me-the-env@show-me-the-env"]\nenabled = true\n');
  assert.deepEqual(activation({ home, env: {} }), { claude: true, codex: true });
  writeFileSync(path.join(home, '.claude', 'settings.json'), JSON.stringify({ enabledPlugins: { 'show-me-the-env@show-me-the-env': false, 'other@win-hooks': true } }));
  writeFileSync(path.join(home, '.codex', 'config.toml'), '[plugins."win-hooks@win-hooks"]\nenabled = false\n');
  assert.deepEqual(activation({ home, env: {} }), { claude: false, codex: false }, 'a disabled entry or another plugin is not this one switched on');
});

test('status is read per host', () => {
  assert.deepEqual(parseStatus('# Claude Code - 5 hook file(s) scanned\n  healthy - every hook\n\n# Codex - 52 hook file(s) scanned\n  2 hook(s) need repair\n'), { claude: { healthy: true }, codex: { healthy: false } });
});

test('every win-hooks cell is explicit and agrees with what the adapter declares', async () => {
  const support = loadSupport();
  const wh = (await builtinRegistry()).get('win-hooks');
  for (const os of support.os) for (const arch of support.arch) for (const operation of support.operations) {
    assert.ok(support.cells.some((c) => c.adapter === 'win-hooks' && [os, '*'].includes(c.os) && [arch, '*'].includes(c.arch) && c.operation === operation), [os, arch, operation].join(' '));
    if (operation === 'detect') continue;
    const cell = supportCell(support, { adapter: 'win-hooks', os, arch, operation });
    assert.equal(['unsupported', 'not-applicable'].includes(cell.status), !declarationFor(wh, operation, { windows: 'win32', macos: 'darwin', linux: 'linux' }[os]).supported, [os, operation].join(' '));
  }
});


test('settings a profile gives win-hooks become one configure action after its install, and none once applied', { skip: !win && 'the package installs on win32 only' }, async (t) => {
  const m = machine(t);
  const real = await builtinRegistry();
  const registry = createRegistry(['win-hooks', 'node'].map((id) => real.get(id)));
  const profile = { tools: [{ id: 'win-hooks', version: '1.14.0' }], settings: { 'win-hooks': { hosts: ['codex'] } } };
  const first = await planTools({ registry, profile, inventory: null, ctx: m.ctx });
  assert.deepEqual(first.map((e) => [e.id, e.operation, e.after]), [['win-hooks', 'install', []], ['win-hooks', 'configure', ['win-hooks']]]);
  const { planLoad } = await import('../src/load.mjs');
  const planned = planLoad({ dataRoot: m.home, profile: { ...profile, files: [], dirs: [] }, home: m.home, platform: 'win32', toolPlan: first, support: loadSupport() });
  const byOp = Object.fromEntries(planned.plan.actions.map((a) => [a.action.operation, a]));
  assert.deepEqual(byOp.configure.dependsOn, [byOp.install.action.actionId]);
  assert.deepEqual(byOp.configure.action.inputs, { hosts: ['codex'], version: '1.14.0' });
  const wh = real.get('win-hooks');
  await applyOperation(wh, 'install', m.ctx, { version: '1.14.0' }, { observation: { installed: false } });
  const done = await applyOperation(wh, 'configure', m.onPath(), { version: '1.14.0', hosts: ['codex'] }, { observation: { installed: true } });
  assert.equal(done.status, 'changed', done.summary);
  const again = await planTools({ registry, profile, inventory: null, ctx: m.onPath() });
  assert.deepEqual(again.map((e) => e.operation), [], 'installed and activated: nothing to plan');
  const noSettings = await planTools({ registry, profile: { tools: profile.tools }, inventory: null, ctx: m.onPath() });
  assert.deepEqual(noSettings, [], 'without settings nothing is activated');
});

