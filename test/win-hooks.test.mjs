import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs, { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRegistry } from '../src/adapters.mjs';
import { builtinRegistry, loadSupport, supportCell } from '../src/inventory.mjs';
import { applyOperation, declarationFor, planTools, preflight } from '../src/lifecycle.mjs';
import { CLI, NOT_WINDOWS, SHIPPED, activation, activationSteps, parseStatus } from '../adapters/win-hooks/adapter.mjs';
import { VERSION, machine as fakeMachine } from './fixtures/fake-win-hooks.mjs';

const win = process.platform === 'win32';
function tmp(t, label) {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'agenv-wh-' + label + '-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}
const machine = (t, extra) => fakeMachine(tmp(t, 'home'), extra);

test('a profile without win-hooks never plans it, and one that selects it installs nothing from npm and activates no host', async (t) => {
  const m = machine(t);
  const real = await builtinRegistry();
  const registry = createRegistry(['win-hooks', 'node', 'git', 'claude-code', 'codex'].map((id) => real.get(id)));
  const ctx = { ...m.ctx, platform: 'win32' };
  const none = await planTools({ registry, profile: { tools: [{ id: 'git', version: '2.47.1' }] }, inventory: null, ctx });
  assert.ok(!none.some((e) => e.id === 'win-hooks'));
  const carried = await planTools({ registry, profile: { tools: [{ id: 'win-hooks', version: VERSION }] }, inventory: null, ctx });
  assert.deepEqual(carried, [], 'the release agenv carries is the one pinned: nothing to install, update or activate');
  const other = await planTools({ registry, profile: { tools: [{ id: 'win-hooks', version: '1.14.0' }] }, inventory: null, ctx });
  assert.deepEqual(other.map((e) => [e.id, e.operation, e.preflight?.blocked?.code]), [['win-hooks', 'update', 'not-applicable']], 'a release agenv does not carry is reported, not fetched');
  assert.equal(other[0].preflight.blocked.reason, SHIPPED);
});

test('on macOS and Linux every win-hooks operation is unsupported with the project reason', async (t) => {
  const wh = (await builtinRegistry()).get('win-hooks');
  for (const platform of ['darwin', 'linux']) for (const op of ['install', 'update', 'configure', 'repair', 'uninstall']) {
    const pf = await preflight(wh, op, { ...machine(t).ctx, platform }, { version: VERSION }, { installed: false });
    assert.deepEqual([pf.blocked?.status, pf.blocked?.reason], ['unsupported', NOT_WINDOWS], platform + ' ' + op);
  }
});

test('win-hooks ships inside agenv: install and update are not applicable on Windows, and detection reads the CLI agenv carries', async (t) => {
  const m = machine(t);
  const wh = (await builtinRegistry()).get('win-hooks');
  for (const op of ['install', 'update']) {
    const pf = await preflight(wh, op, { ...m.ctx, platform: 'win32' }, { version: VERSION }, { installed: false });
    assert.deepEqual([pf.blocked?.code, pf.blocked?.reason], ['not-applicable', SHIPPED], op);
  }
  const seen = await wh.detect({ ...m.ctx, platform: 'win32' });
  assert.deepEqual([seen.installed, seen.executable, seen.route.manager, seen.route.path, seen.route.version, seen.hosts.claude.healthy, seen.hosts.codex.healthy], [true, true, 'agenv', m.cli, VERSION, true, true]);
  const shipped = await wh.detect({ home: m.home, env: {}, platform: 'linux' });
  const plugin = JSON.parse(fs.readFileSync(new URL('../plugins/win-hooks/package.json', import.meta.url), 'utf8'));
  assert.deepEqual([shipped.installed, shipped.route.path, shipped.route.version], [true, CLI, plugin.version], 'with no stand-in named, detection reads the plugin this package ships');
  const pkg = JSON.parse(fs.readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
  assert.ok(pkg.files.includes('plugins/win-hooks/package.json'), 'the npm package carries the file the version is read from');
});

test('activation registers the plugin only with the hosts named, from this repository on both hosts, and repair runs the CLI agenv carries', { skip: !win && 'win-hooks activates and repairs on Windows only' }, async (t) => {
  assert.deepEqual(activationSteps(['codex']).map((s) => s.run.join(' ')), ['codex plugin marketplace add LilMGenius/show-me-the-env', 'codex plugin add show-me-the-env@show-me-the-env']);
  assert.throws(() => activationSteps(['cursor']), /claude and codex only/);
  const m = machine(t);
  const wh = (await builtinRegistry()).get('win-hooks');
  const nobody = await applyOperation(wh, 'configure', m.ctx, { version: VERSION }, { observation: { installed: true } });
  assert.equal(nobody.status, 'satisfied');
  assert.deepEqual(m.calls(), [], 'declined activation registers nothing');
  await applyOperation(wh, 'configure', m.ctx, { version: VERSION, hosts: ['claude'] }, { observation: { installed: true } });
  assert.deepEqual(m.calls().map((c) => c.join(' ')), ['claude plugin marketplace add LilMGenius/show-me-the-env', 'claude plugin install show-me-the-env@show-me-the-env']);
  writeFileSync(m.env.FAKE_HOOKS_STATE, 'broken');
  const fixed = await applyOperation(wh, 'repair', m.ctx, {}, { observation: { installed: true } });
  assert.equal(fixed.status, 'changed', fixed.summary);
  assert.ok(m.calls().some((c) => c.join(' ') === 'win-hooks patch claude codex'));
  assert.deepEqual(fixed.records.map((r) => [r.executable, r.args[0]]), [[process.execPath, m.cli]], 'the CLI agenv carries, under the Node agenv runs on');
  const stuck = machine(t, { FAKE_PATCH_FAILS: '1' });
  writeFileSync(stuck.env.FAKE_HOOKS_STATE, 'broken');
  const still = await applyOperation(wh, 'repair', stuck.ctx, {}, { observation: { installed: true } });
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


test('settings a profile gives win-hooks become one configure action, and none once applied', { skip: !win && 'win-hooks activates on Windows only' }, async (t) => {
  const m = machine(t);
  const real = await builtinRegistry();
  const registry = createRegistry(['win-hooks', 'node'].map((id) => real.get(id)));
  const profile = { tools: [{ id: 'win-hooks', version: VERSION }], settings: { 'win-hooks': { hosts: ['codex'] } } };
  const first = await planTools({ registry, profile, inventory: null, ctx: m.ctx });
  assert.deepEqual(first.map((e) => [e.id, e.operation, e.after]), [['win-hooks', 'configure', []]]);
  const { planLoad } = await import('../src/load.mjs');
  const planned = planLoad({ dataRoot: m.home, profile: { ...profile, files: [], dirs: [] }, home: m.home, platform: 'win32', toolPlan: first, support: loadSupport() });
  const configure = planned.plan.actions.find((a) => a.action.operation === 'configure');
  assert.deepEqual([configure.dependsOn ?? [], configure.action.inputs], [[], { hosts: ['codex'], version: VERSION }]);
  const wh = real.get('win-hooks');
  const done = await applyOperation(wh, 'configure', m.ctx, { version: VERSION, hosts: ['codex'] }, { observation: { installed: true } });
  assert.equal(done.status, 'changed', done.summary);
  const again = await planTools({ registry, profile, inventory: null, ctx: m.ctx });
  assert.deepEqual(again.map((e) => e.operation), [], 'activated: nothing to plan');
  const noSettings = await planTools({ registry, profile: { tools: profile.tools }, inventory: null, ctx: m.ctx });
  assert.deepEqual(noSettings, [], 'without settings nothing is activated');
});

