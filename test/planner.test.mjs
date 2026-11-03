import { test } from 'node:test';
import assert from 'node:assert/strict';
import { canonical, digest, portable } from '../src/canonical.mjs';
import { compilePlan, PlanError } from '../src/planner.mjs';
import { loadSupport } from '../src/inventory.mjs';

const platform = { os: 'windows', arch: 'x64' };
const support = loadSupport();
const sha = (c) => c.repeat(64);
const desired = () => [
  { id: 'node', adapterId: 'node', operation: 'install', inputs: { version: '22.11.0', download: { url: 'https://example.invalid/node.zip', sha256: sha('1') } }, writes: ['package:node'], permissions: ['network'] },
  { id: 'codex', adapterId: 'codex', operation: 'install', inputs: { version: '0.166.0' }, writes: ['package:codex'], reads: ['package:node'], permissions: ['network'] },
  { id: 'codex-config', adapterId: 'codex', operation: 'configure', inputs: { model: 'example-model' }, writes: ['config:codex/config.toml'], after: ['codex'] },
];
const observed = () => ({
  'package:node': { digest: sha('a'), observedAt: '2026-11-03T10:00:00Z', pid: 4242 },
  'package:codex': { digest: null, observedAt: '2026-11-03T10:00:01Z', pid: 4242 },
  'config:codex/config.toml': { digest: sha('c'), observedAt: '2026-11-03T10:00:02Z', pid: 4242 },
});
const compile = (over = {}) => compilePlan({ profileRevision: null, platform, desired: desired(), observed: observed(), support, approvedPermissions: ['network'], ...over });

test('canonical bytes sort keys, keep array order and refuse what JSON cannot carry', () => {
  assert.equal(canonical({ b: [3, 1], a: { d: 1, c: null } }), '{"a":{"c":null,"d":1},"b":[3,1]}');
  assert.throws(() => canonical({ a: undefined }), /undefined/);
  assert.throws(() => canonical({ a: Number.NaN }), /finite/);
  assert.equal(digest({ x: 1, y: 2 }), digest({ y: 2, x: 1 }));
});

test('equal relevant inputs give identical plan bytes despite times, process ids and order', () => {
  const a = compile();
  const shuffled = desired().reverse();
  const later = Object.fromEntries(Object.entries(observed()).map(([k, v]) => [k, { ...v, observedAt: '2026-12-01T00:00:00Z', pid: 99 }]));
  const b = compilePlan({ profileRevision: null, platform, desired: shuffled, observed: later, support, approvedPermissions: ['network'] });
  assert.equal(a.bytes, b.bytes);
  assert.equal(a.digest, b.digest);
  assert.doesNotMatch(a.bytes, /2026-|4242|observedAt/);
});

test('dependencies order the plan: a writer before its reader, an explicit after before its follower', () => {
  const { plan } = compile();
  const pos = Object.fromEntries(plan.actions.map((x, i) => [x.action.adapterId + ':' + x.action.operation, i]));
  assert.ok(pos['node:install'] < pos['codex:install']);
  assert.ok(pos['codex:install'] < pos['codex:configure']);
  const codexInstall = plan.actions[pos['codex:install']];
  assert.deepEqual(codexInstall.dependsOn, [plan.actions[pos['node:install']].action.actionId]);
});

test('changed relevant state changes the action identity, unrelated state does not', () => {
  const base = compile().plan.actions.find((x) => x.action.operation === 'configure').action.actionId;
  const moved = observed();
  moved['config:codex/config.toml'].digest = sha('d');
  assert.notEqual(compile({ observed: moved }).plan.actions.find((x) => x.action.operation === 'configure').action.actionId, base);
  const unrelated = { ...observed(), 'file:elsewhere': { digest: sha('e') } };
  assert.equal(compile({ observed: unrelated }).plan.actions.find((x) => x.action.operation === 'configure').action.actionId, base);
});

test('a home path never reaches the plan', () => {
  const home = 'D:\\home dirs\\someone';
  const items = desired();
  items[2].inputs = { path: home + '\\.codex\\config.toml' };
  const { bytes } = compilePlan({ profileRevision: null, platform, desired: items, observed: observed(), support, approvedPermissions: ['network'], home });
  assert.doesNotMatch(bytes, /someone/);
  assert.match(bytes, /\{HOME\}/);
  assert.equal(portable('D:/home dirs/someone/x', home), '{HOME}/x');
});

test('a dependency cycle fails before anything runs', () => {
  const items = desired();
  items[0].after = ['codex-config'];
  assert.throws(() => compilePlan({ profileRevision: null, platform, desired: items, observed: observed(), support }), (e) => e instanceof PlanError && e.code === 'cycle' && e.exitCode === 2);
});

test('a download without a digest and an unpinned install fail', () => {
  const noDigest = desired();
  delete noDigest[0].inputs.download.sha256;
  assert.throws(() => compilePlan({ profileRevision: null, platform, desired: noDigest, support }), (e) => e.code === 'missing-digest');
  const unpinned = desired();
  delete unpinned[1].inputs.version;
  assert.throws(() => compilePlan({ profileRevision: null, platform, desired: unpinned, support }), (e) => e.code === 'unpinned');
});

test('two actions wanting one resource differently conflict, identical ones merge', () => {
  const clash = [...desired(), { id: 'other-config', adapterId: 'codex', operation: 'configure', inputs: { model: 'another' }, writes: ['config:codex/config.toml'] }];
  assert.throws(() => compilePlan({ profileRevision: null, platform, desired: clash, support }), (e) => e.code === 'conflicting-desired');
  const same = [...desired(), { id: 'same-config', adapterId: 'codex', operation: 'configure', inputs: { model: 'example-model' }, writes: ['config:codex/config.toml'] }];
  assert.doesNotThrow(() => compilePlan({ profileRevision: null, platform, desired: same, support, approvedPermissions: ['network'] }));
});

test('unapproved permissions need consent, unsupported cells are exposed and local overrides survive', () => {
  const withoutApproval = compile({ approvedPermissions: [] }).plan;
  assert.deepEqual(withoutApproval.actions.filter((x) => x.requires === 'consent').map((x) => x.action.operation).sort(), ['install', 'install']);
  const unsupported = { ...support, cells: [...support.cells, { adapter: 'codex', os: 'windows', arch: 'x64', operation: 'configure', status: 'unsupported', reason: 'fixture' }] };
  assert.equal(compile({ support: unsupported }).plan.actions.find((x) => x.action.operation === 'configure').requires, 'unsupported');
  const kept = compile({ overrides: ['config:codex/config.toml'] }).plan;
  assert.equal(kept.actions.some((x) => x.action.operation === 'configure'), false);
  assert.deepEqual(kept.preserved, [{ resourceKey: 'config:codex/config.toml', desiredBy: 'codex-config', reason: 'local override' }]);
});
