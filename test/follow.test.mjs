import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRegistry } from '../src/adapters.mjs';
import { openJournal } from '../src/journal.mjs';
import { indexEntry, loadCatalog } from '../src/profiles/catalog.mjs';
import { profileBytes } from '../src/profiles/export.mjs';
import { applyAdoption, followStatus, markStale, planAdoption, readAdoption, readRevision, setFollow } from '../src/profiles/follow.mjs';
import { fakeAdapter, world } from './fixtures/fake-manager.mjs';

const support = { schemaVersion: 1, os: ['windows', 'macos', 'linux'], arch: ['x64', 'arm64'], operations: ['detect', 'install', 'configure', 'update', 'repair', 'auth', 'service', 'uninstall'], default: { status: 'unverified', reason: 'test' }, cells: [] };
const registry = createRegistry([fakeAdapter(), fakeAdapter({ id: 'second' })]);
const here = { win32: 'windows', darwin: 'macos', linux: 'linux' }[process.platform];

function profile(tools, permissions = ['network']) {
  return { schemaVersion: 1, kind: 'public-profile', id: 'sample-setup', creator: 'sample', authorshipKind: 'original', license: 'MIT', intendedWorkflow: 'A sample.', platforms: [{ os: here, arch: process.arch === 'arm64' ? 'arm64' : 'x64' }], tools, settings: {}, permissions, collectionWindow: { maxAgeDays: 30 } };
}

// A catalog root holding one revision of sample-setup; publish() replaces it with a newer one.
function catalog(t) {
  const root = mkdtempSync(path.join(os.tmpdir(), 'agenv-follow-cat-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const publish = (p) => {
    mkdirSync(path.join(root, p.id), { recursive: true });
    const bytes = Buffer.from(profileBytes(p));
    writeFileSync(path.join(root, p.id, 'profile.json'), bytes);
    writeFileSync(path.join(root, 'index.json'), JSON.stringify({ schemaVersion: 1, profiles: [indexEntry({ profile: p, bytes, rel: p.id + '/profile.json', creatorApproved: true, support })] }));
    return loadCatalog({ registry, support, root })[0];
  };
  return { root, publish };
}

function machine(t) {
  const w = world(mkdtempSync(path.join(os.tmpdir(), 'agenv-follow-home-')));
  t.after(() => rmSync(w.root, { recursive: true, force: true }));
  const stateRoot = path.join(w.root, 'state');
  return { ...w, stateRoot, onPath: { ...w.ctx, env: { ...w.ctx.env, PATH: w.fresh + path.delimiter + w.ctx.env.PATH } } };
}

async function adopt(c, m, entry, policy) {
  const plan = await planAdoption({ root: c.root, entry, registry, support, ctx: m.ctx, stateRoot: m.stateRoot });
  return applyAdoption({ entry, adoptionPlan: plan, approval: plan.consent, registry, ctx: m.ctx, stateRoot: m.stateRoot, journal: openJournal({ stateRoot: m.stateRoot, home: m.root }), policy });
}

test('adopting applies the approved plan once, and the same revision is a no-op', async (t) => {
  const c = catalog(t);
  const m = machine(t);
  const entry = c.publish(profile([{ id: 'faketool', version: '1.0.0' }]));
  const plan = await planAdoption({ root: c.root, entry, registry, support, ctx: m.ctx, stateRoot: m.stateRoot });
  await assert.rejects(applyAdoption({ entry, adoptionPlan: plan, approval: '0'.repeat(64), registry, ctx: m.ctx, stateRoot: m.stateRoot, journal: null }), (e) => e.code === 'approval-mismatch');
  assert.equal(existsSync(m.stateRoot), false, 'a refused approval changes nothing');
  const { run, adoption } = await adopt(c, m, entry);
  assert.equal(run.exitCode, 0);
  assert.deepEqual([adoption.policy, adoption.following, adoption.verification.faketool, adoption.revision.digest], ['review', true, 'current', entry.revision.digest]);
  assert.equal(followStatus({ stateRoot: m.stateRoot, root: c.root, entry }).status, 'current');
  const again = await planAdoption({ root: c.root, entry, registry, support, ctx: m.onPath, stateRoot: m.stateRoot });
  assert.equal(again.planned.plan.actions.length, 0);
});

test('a newer revision waits for review, marks what it touches stale across restarts, and compatible-auto applies only what asks for nothing new', async (t) => {
  const c = catalog(t);
  const m = machine(t);
  await adopt(c, m, c.publish(profile([{ id: 'faketool', version: '1.0.0' }])));
  const v2 = c.publish(profile([{ id: 'faketool', version: '2.0.0' }]));
  const review = followStatus({ stateRoot: m.stateRoot, root: c.root, entry: v2 });
  assert.deepEqual([review.status, review.needsConsent, review.diff.tools.changed], ['update-available', true, [{ id: 'faketool', from: '1.0.0', to: '2.0.0' }]]);
  assert.deepEqual(review.stale, ['faketool']);
  assert.equal(readAdoption(m.stateRoot, 'sample-setup').verification.faketool, 'current', 'checking changes nothing');
  markStale(m.stateRoot, 'sample-setup', review.stale);
  assert.equal(readAdoption(m.stateRoot, 'sample-setup').verification.faketool, 'stale', 'the stale mark is written');
  assert.equal(readAdoption(m.stateRoot, 'sample-setup').revision.digest !== v2.revision.digest, true, 'nothing was applied');
  setFollow(m.stateRoot, 'sample-setup', { policy: 'compatible-auto' });
  assert.equal(followStatus({ stateRoot: m.stateRoot, root: c.root, entry: v2 }).needsConsent, false);
  const wider = c.publish(profile([{ id: 'faketool', version: '2.0.0' }, { id: 'second', version: '1.0.0' }], ['network', 'elevate']));
  const scope = followStatus({ stateRoot: m.stateRoot, root: c.root, entry: wider });
  assert.deepEqual([scope.needsConsent, scope.diff.permissions.added, scope.diff.tools.added], [true, ['elevate'], ['second']], 'compatible-auto never approves a new permission or adapter');
  assert.match(scope.reason, /permission elevate, adapter second/);
});

test('a profile whose bytes do not match the catalog digest is refused before anything is planned', async (t) => {
  const c = catalog(t);
  const entry = c.publish(profile([{ id: 'faketool', version: '1.0.0' }]));
  writeFileSync(path.join(c.root, entry.revision.path), readFileSync(path.join(c.root, entry.revision.path), 'utf8').replace('1.0.0', '9.9.9'));
  assert.throws(() => readRevision(c.root, entry), (e) => e.code === 'digest-mismatch');
  const m = machine(t);
  await assert.rejects(planAdoption({ root: c.root, entry, registry, support, ctx: m.ctx, stateRoot: m.stateRoot }), (e) => e.code === 'digest-mismatch');
});

test('stop-follow and local overrides are written, so they hold after a restart', async (t) => {
  const c = catalog(t);
  const m = machine(t);
  await adopt(c, m, c.publish(profile([{ id: 'faketool', version: '1.0.0' }])));
  setFollow(m.stateRoot, 'sample-setup', { override: 'package:faketool' });
  const v2 = c.publish(profile([{ id: 'faketool', version: '2.0.0' }]));
  const kept = await planAdoption({ root: c.root, entry: v2, registry, support, ctx: m.onPath, stateRoot: m.stateRoot });
  assert.deepEqual([kept.planned.plan.actions.length, kept.preserved.map((p) => p.resourceKey)], [0, ['package:faketool']], 'the kept package is not updated');
  setFollow(m.stateRoot, 'sample-setup', { following: false });
  const fresh = JSON.parse(readFileSync(path.join(m.stateRoot, 'adoptions', 'sample-setup.json'), 'utf8'));
  assert.deepEqual([fresh.following, fresh.overrides], [false, ['package:faketool']]);
  assert.equal(followStatus({ stateRoot: m.stateRoot, root: c.root, entry: v2 }).status, 'stopped');
  assert.throws(() => setFollow(m.stateRoot, 'sample-setup', { policy: 'always' }), (e) => e.code === 'invalid-policy');
});

