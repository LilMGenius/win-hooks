import { test } from 'node:test';
import assert from 'node:assert/strict';
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRegistry } from '../src/adapters.mjs';
import { builtinRegistry, inspect, loadSupport } from '../src/inventory.mjs';
import { planTools } from '../src/lifecycle.mjs';
import { CATALOG_ROOT, checkCatalog, indexEntry, loadCatalog } from '../src/profiles/catalog.mjs';
import { exportProfile, profileBytes, scanPublic } from '../src/profiles/export.mjs';

function copyCatalog(t) {
  const root = path.join(mkdtempSync(path.join(os.tmpdir(), 'agenv-cat-')), 'profiles');
  t.after(() => rmSync(path.dirname(root), { recursive: true, force: true }));
  cpSync(CATALOG_ROOT, root, { recursive: true });
  return root;
}
const editIndex = (root, fn) => { const f = path.join(root, 'index.json'); const i = JSON.parse(readFileSync(f, 'utf8')); fn(i.profiles[0]); writeFileSync(f, JSON.stringify(i)); };
const codes = (problems) => [...new Set(problems.map((p) => p.code))].sort();

test('the shipped catalog passes every check, and its first entry is the founder profile', async () => {
  const registry = await builtinRegistry();
  const entries = loadCatalog({ registry, support: loadSupport() });
  assert.equal(entries[0].id, 'lilmgenius-agent-setup');
  assert.deepEqual([entries[0].creator, entries[0].label, entries[0].authorshipKind], ['LilMGenius', 'creator', 'original']);
  assert.deepEqual(scanPublic(entries[0].profile), []);
});

test('every registered adapter is reachable through inventory and planning on every platform', async (t) => {
  const registry = await builtinRegistry();
  const home = mkdtempSync(path.join(os.tmpdir(), 'agenv-reach-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  for (const platform of ['win32', 'darwin', 'linux']) {
    const ctx = { env: { PATH: home }, platform, arch: 'x64', home, addToPath: async () => ({ changed: false }), freshWhich: async () => null };
    const inv = await inspect({ registry, select: registry.ids(), ctx });
    assert.deepEqual(inv.failures, [], platform);
    for (const id of registry.ids()) {
      const profile = { tools: [{ id, version: registry.get(id).defaultVersion ?? '1.0.0' }] };
      const entries = await planTools({ registry, profile, inventory: inv, ctx });
      assert.ok(entries.some((e) => e.id === id), platform + ' ' + id + ' was not planned');
    }
  }
});

test('a removed adapter, overstated support, forged authorship, private data and traversal each fail the catalog', async (t) => {
  const real = await builtinRegistry();
  const support = loadSupport();
  const without = createRegistry(real.ids().filter((id) => id !== 'codex').map((id) => real.get(id)));
  assert.deepEqual(codes(checkCatalog({ registry: without, support, root: copyCatalog(t) })), ['unregistered-adapter']);
  const over = copyCatalog(t);
  // Claim verified for a tool whose cell is not.
  editIndex(over, (e) => { const c = e.compatibility['windows-x64']; c[Object.keys(c).find((k) => c[k] !== 'verified')] = 'verified'; });
  assert.deepEqual(codes(checkCatalog({ registry: real, support, root: over })), ['overstated-support']);
  // Support that rose after the export is only out of date, never an overstatement.
  const under = copyCatalog(t);
  editIndex(under, (e) => { const c = e.compatibility['windows-x64']; c[Object.keys(c).find((k) => c[k] === 'verified')] = 'unverified'; });
  assert.deepEqual(checkCatalog({ registry: real, support, root: under }), []);
  const forged = copyCatalog(t);
  editIndex(forged, (e) => { e.creatorApproved = false; });
  assert.deepEqual(codes(checkCatalog({ registry: real, support, root: forged })), ['forged-authorship']);
  const other = copyCatalog(t);
  editIndex(other, (e) => { e.creator = 'someone-else'; });
  assert.deepEqual(codes(checkCatalog({ registry: real, support, root: other })), ['forged-authorship']);
  const leaky = copyCatalog(t);
  const file = path.join(leaky, 'lilmgenius-agent-setup', 'profile.json');
  const p = JSON.parse(readFileSync(file, 'utf8'));
  p.settings['win-hooks'].note = 'see ghp_' + 'a'.repeat(30);
  const bytes = profileBytes(p);
  writeFileSync(file, bytes);
  editIndex(leaky, (e) => Object.assign(e, indexEntry({ profile: p, bytes: Buffer.from(bytes), rel: e.path, creatorApproved: true, support })));
  assert.deepEqual(codes(checkCatalog({ registry: real, support, root: leaky })), ['private-data']);
  const secretKey = copyCatalog(t);
  const f2 = path.join(secretKey, 'lilmgenius-agent-setup', 'profile.json');
  const p2 = JSON.parse(readFileSync(f2, 'utf8'));
  p2.settings['win-hooks'].token = 'x';
  writeFileSync(f2, JSON.stringify(p2));
  assert.deepEqual(codes(checkCatalog({ registry: real, support, root: secretKey })), ['invalid-profile']);
  const escape = copyCatalog(t);
  editIndex(escape, (e) => { e.path = '../outside/profile.json'; });
  assert.deepEqual(codes(checkCatalog({ registry: real, support, root: escape })), ['traversal']);
  const stale = copyCatalog(t);
  writeFileSync(path.join(stale, 'lilmgenius-agent-setup', 'profile.json'), readFileSync(path.join(stale, 'lilmgenius-agent-setup', 'profile.json'), 'utf8') + ' ');
  assert.deepEqual(codes(checkCatalog({ registry: real, support, root: stale })), ['stale-revision']);
});

test('an unapproved profile is community-inspired and cannot claim to be the creator original', async (t) => {
  const real = await builtinRegistry();
  const support = loadSupport();
  const root = copyCatalog(t);
  editIndex(root, (e) => { e.creatorApproved = false; e.label = 'community-inspired'; });
  assert.deepEqual(codes(checkCatalog({ registry: real, support, root })), ['forged-authorship'], 'authorshipKind original still claimed');
  const f = path.join(root, 'lilmgenius-agent-setup', 'profile.json');
  const p = { ...JSON.parse(readFileSync(f, 'utf8')), authorshipKind: 'adapted' };
  const bytes = profileBytes(p);
  writeFileSync(f, bytes);
  editIndex(root, (e) => Object.assign(e, indexEntry({ profile: p, bytes: Buffer.from(bytes), rel: e.path, creatorApproved: false, support })));
  assert.deepEqual(checkCatalog({ registry: real, support, root }), []);
});

test('export reads only allowlisted facts, so paths, endpoints, accounts and secrets in a save never reach the profile', async () => {
  const registry = await builtinRegistry();
  const manifest = {
    name: 'private-save', description: 'mail me at someone@example.com', capturedFrom: { os: 'windows', home: 'D:\\Profiles\\pat' },
    npmGlobals: ['@openai/codex@0.166.0', 'some-private-tool@1.0.0'], tools: [{ id: 'cli-proxy-api', version: '8.0.29' }], cliProxyApi: { listen: '127.0.0.1:8317', authDir: '{HOME}/.cli-proxy-api' },
    env: { OPENAI_API_KEY: 'sk-' + 'b'.repeat(40) }, files: [{ repo: 'secrets/identity.json', live: '{HOME}/x' }], git: { config: 'configs/git/.gitconfig' },
    codexPlugins: { marketplaces: { 'win-hooks': 'https://github.com/LilMGenius/win-hooks.git' } }, chatgptConnectors: { list: ['acct-123e4567-e89b-12d3-a456-426614174000'] },
  };
  const { profile, omitted } = exportProfile({ manifest, versions: { git: '2.47.1', 'win-hooks': '1.14.0' }, registry, id: 'example', creator: 'example', intendedWorkflow: 'Codex work.' });
  assert.deepEqual(profile.tools.map((t) => t.id), ['cli-proxy-api', 'codex', 'git', 'win-hooks']);
  assert.deepEqual(profile.settings, { 'win-hooks': { hosts: ['codex'] } });
  assert.deepEqual(scanPublic(profile), []);
  const text = JSON.stringify(profile);
  for (const needle of ['127.0.0.1', 'example.com', 'Profiles', 'sk-', 'secrets', 'acct-', 'private-tool', '.gitconfig']) assert.ok(!text.includes(needle), needle);
  assert.deepEqual(omitted, []);
  assert.deepEqual(scanPublic({ a: 'E:\\Data\\x', b: '{HOME}/y', c: 'http://localhost:1', d: 'AGENV_CANARY_' + 'Q' }).map((f) => f.kind), ['absolute-path', 'home-token', 'private-endpoint', 'canary']);
});

