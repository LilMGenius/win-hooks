import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { commitSave, prepareSave, preview } from '../src/save.mjs';
import { fromPortable, toPortable } from '../src/portable.mjs';
import { run } from '../src/runtime.mjs';
import { whichAll } from '../src/adapters.mjs';

const win = process.platform === 'win32';
const app = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');

function tmp(t, label) {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'agenv-save-' + label + '-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function machine(t, files = {}) {
  const home = tmp(t, 'home');
  const dataRoot = path.join(tmp(t, 'data'), '.agenv');
  mkdirSync(dataRoot, { recursive: true });
  for (const [rel, text] of Object.entries(files)) { mkdirSync(path.dirname(path.join(home, rel)), { recursive: true }); writeFileSync(path.join(home, rel), text.replaceAll('<HOME>', home)); }
  return { home, dataRoot };
}

const profile = {
  files: [
    { repo: 'configs/tool/settings.json', live: '{HOME}/.tool/settings.json', rewritePaths: true },
    { repo: 'configs/tool/optional.json', live: '{HOME}/.tool/optional.json', optional: true },
    { repo: 'secrets/tool/auth.json', live: '{HOME}/.tool/auth.json', optional: true },
  ],
  dirs: [{ repo: 'configs/tool/rules', live: '{HOME}/.tool/rules', include: ['*.rules'] }],
};

function writeManifest(dataRoot, extra = {}) {
  writeFileSync(path.join(dataRoot, 'manifest.json'), JSON.stringify({ ...profile, npmGlobals: ['keep@1.0.0', 'gone@2.0.0'], ...extra }, null, 2) + '\n');
}

test('home tokens match the PowerShell implementation byte for byte', async (t) => {
  const [pwsh] = await whichAll('pwsh');
  assert.ok(pwsh, 'pwsh is required to compare the two implementations');
  const home = win ? 'D:\\Profiles\\Some.One' : '/srv/profiles/some.one';
  const forms = win ? [home, home.replaceAll('\\', '\\\\'), home.replaceAll('\\', '\\\\\\\\'), home.replaceAll('\\', '/'), home.replaceAll('\\', '//'), home.toLowerCase(), 'd' + home.slice(1)] : [home, home.toUpperCase(), home.replaceAll('/', '//')];
  const sample = forms.map((f, i) => 'k' + i + '=' + f + '/x').join('\n');
  const input = path.join(tmp(t, 'tok'), 'in.txt');
  writeFileSync(input, sample);
  const script = '. ' + JSON.stringify(path.join(app, 'scripts', 'common.ps1')).replaceAll('"', "'") + '; [Console]::Out.Write((ConvertTo-Portable ([IO.File]::ReadAllText(' + "'" + input + "'" + '))))';
  // common.ps1 reads USERPROFILE before HOME; HOME stays real because pwsh needs it to start.
  const env = { ...process.env, USERPROFILE: home };
  const r = await run({ executable: pwsh, args: ['-NoProfile', '-NonInteractive', '-Command', script], env, timeoutMs: 60_000 });
  assert.equal(r.exit, 0, r.stderr.text);
  assert.equal(toPortable(sample, home), r.stdout.text);
  assert.equal(fromPortable(toPortable(sample, home), home), sample);
});

test('a save previews, commits only with its approval, and restores the captured content', async (t) => {
  const { home, dataRoot } = machine(t, { '.tool/settings.json': '{"path":"<HOME>/.tool/cache"}', '.tool/rules/a.rules': 'allow x', '.tool/rules/skip.txt': 'not included' });
  writeManifest(dataRoot);
  const prepared = await prepareSave({ dataRoot, profile, home, lists: { npmGlobals: ['keep@1.0.0'] } });
  assert.equal(prepared.status, 'needs-consent');
  assert.deepEqual(prepared.preview.changes.map((c) => c.path), ['configs/tool/rules/a.rules', 'configs/tool/settings.json']);
  assert.deepEqual(prepared.preview.listChanges, [{ key: 'npmGlobals', removed: ['gone@2.0.0'], added: [] }]);
  assert.throws(() => commitSave(prepared, { approval: 'f'.repeat(64) }), (e) => e.code === 'approval-mismatch');
  assert.equal(existsSync(path.join(dataRoot, 'configs')), false);
  const done = commitSave(prepared, { approval: prepared.preview.digest });
  assert.equal(done.status, 'changed');
  const saved = readFileSync(path.join(dataRoot, 'configs/tool/settings.json'), 'utf8');
  assert.equal(saved.includes(home), false);
  assert.equal(fromPortable(saved, home), readFileSync(path.join(home, '.tool/settings.json'), 'utf8'));
  assert.deepEqual(JSON.parse(readFileSync(path.join(dataRoot, 'manifest.json'), 'utf8')).npmGlobals, ['keep@1.0.0']);
  const again = await prepareSave({ dataRoot, profile, home, lists: { npmGlobals: ['keep@1.0.0'] } });
  assert.equal(again.status, 'satisfied');
});

// A tool pin is what load installs, so a pinned tool that runs here at another version moves its pin,
// and one not seen running keeps it (an update outside agenv once left cli-proxy-api pinned two
// releases behind the binary the machine ran).
test('a save moves a pinned tool forward to the version this machine runs', async (t) => {
  const { home, dataRoot } = machine(t, { '.tool/settings.json': '{}', '.tool/rules/a.rules': 'allow x' });
  writeManifest(dataRoot, { npmGlobals: ['keep@1.0.0'], tools: [{ id: 'proxy', version: '8.0.29' }, { id: 'idle', version: '1.0.0' }, { id: 'same', version: '2.0.0' }, { id: 'stale', version: '1.10.0' }] });
  let prepared = await prepareSave({ dataRoot, profile, home, lists: { npmGlobals: ['keep@1.0.0'] } });
  prepared.pins = { proxy: '8.1.3', same: '2.0.0', unpinned: '9.9.9', stale: '1.9.9' };
  prepared = preview({ ...prepared, preview: null });
  assert.deepEqual(prepared.preview.pinChanges, [{ id: 'proxy', from: '8.0.29', to: '8.1.3' }]);
  commitSave(prepared, { approval: prepared.preview.digest });
  assert.deepEqual(JSON.parse(readFileSync(path.join(dataRoot, 'manifest.json'), 'utf8')).tools, [{ id: 'proxy', version: '8.1.3' }, { id: 'idle', version: '1.0.0' }, { id: 'same', version: '2.0.0' }, { id: 'stale', version: '1.10.0' }]);
  let again = await prepareSave({ dataRoot, profile, home, lists: { npmGlobals: ['keep@1.0.0'] } });
  again.pins = { proxy: '8.1.3' };
  again = preview({ ...again, preview: null });
  assert.equal(again.status, 'satisfied');
});

// Claude Code keeps its MCP servers inside ~/.claude.json beside the account state: a profile file
// with only takes just those keys, and load puts them back without touching the rest.
test('a settings file read with only saves just the named keys', async (t) => {
  const { home, dataRoot } = machine(t, { '.claude.json': JSON.stringify({ oauthAccount: { emailAddress: 'someone@example.com' }, numStartups: 9, mcpServers: { pencil: { command: '<HOME>/bin/pencil', args: [] } } }) });
  const p = { files: [{ repo: 'configs/claude/mcp-servers.json', live: '{HOME}/.claude.json', rewritePaths: true, only: ['mcpServers'] }], dirs: [] };
  writeFileSync(path.join(dataRoot, 'manifest.json'), JSON.stringify(p, null, 2) + '\n');
  const prepared = await prepareSave({ dataRoot, profile: p, home });
  commitSave(prepared, { approval: prepared.preview.digest });
  const saved = JSON.parse(readFileSync(path.join(dataRoot, 'configs/claude/mcp-servers.json'), 'utf8'));
  assert.deepEqual(Object.keys(saved), ['mcpServers']);
  assert.equal(saved.mcpServers.pencil.command.includes(home), false, 'home paths are portable');
});

// An adapter names fields of a settings file that belong to this machine or person (a device id,
// payment cards): save leaves them out of the profile.
test('fields a settings file marks omitted never reach the profile', async (t) => {
  const { home, dataRoot } = machine(t, { '.app/settings.json': JSON.stringify({ theme: 'dark', routineDeviceId: 'dev-0001', paymentUse: { cards: [{ last4: '4242' }], enabled: true } }) });
  const p = { files: [{ repo: 'configs/app/settings.json', live: '{HOME}/.app/settings.json', omit: ['routineDeviceId', 'paymentUse.cards'] }], dirs: [] };
  writeFileSync(path.join(dataRoot, 'manifest.json'), JSON.stringify(p, null, 2) + '\n');
  const prepared = await prepareSave({ dataRoot, profile: p, home });
  commitSave(prepared, { approval: prepared.preview.digest });
  assert.deepEqual(JSON.parse(readFileSync(path.join(dataRoot, 'configs/app/settings.json'), 'utf8')), { theme: 'dark', paymentUse: { enabled: true } });
  writeFileSync(path.join(home, '.app/settings.json'), 'not json');
  const broken = await prepareSave({ dataRoot, profile: p, home });
  assert.deepEqual(broken.preview.refused.map((r) => r.repo), ['configs/app/settings.json'], 'a file whose omitted fields cannot be found is refused');
});

test('a preview made stale by a data root change cannot be committed', async (t) => {
  const { home, dataRoot } = machine(t, { '.tool/settings.json': '{}', '.tool/rules/a.rules': 'x' });
  writeManifest(dataRoot);
  const prepared = await prepareSave({ dataRoot, profile, home });
  mkdirSync(path.join(dataRoot, 'configs/tool'), { recursive: true });
  writeFileSync(path.join(dataRoot, 'configs/tool/settings.json'), 'someone else');
  assert.throws(() => commitSave(prepared, { approval: prepared.preview.digest }), (e) => e.code === 'stale-preview');
  assert.equal(readFileSync(path.join(dataRoot, 'configs/tool/settings.json'), 'utf8'), 'someone else');
});

test('credentials stay out by default and become authentication requirements', async (t) => {
  const { home, dataRoot } = machine(t, { '.tool/settings.json': '{}', '.tool/auth.json': '{"session":"x"}', '.tool/rules/a.rules': 'x' });
  writeManifest(dataRoot);
  const prepared = await prepareSave({ dataRoot, profile, home });
  assert.deepEqual(prepared.preview.authRequirements, [{ repo: 'secrets/tool/auth.json', adapterId: 'tool', kind: 'login' }]);
  assert.equal(prepared.preview.changes.some((c) => c.path.startsWith('secrets/')), false);
  const opted = await prepareSave({ dataRoot, profile, home, includeSecrets: true });
  assert.ok(opted.preview.changes.some((c) => c.path === 'secrets/tool/auth.json'));
});

test('a planted canary in a nonsecret file blocks the whole save', async (t) => {
  const { home, dataRoot } = machine(t, { '.tool/settings.json': '{"token":"AGENV_CANARY_' + 'Z9Y8X7W6"}', '.tool/rules/a.rules': 'x' });
  writeManifest(dataRoot);
  const prepared = await prepareSave({ dataRoot, profile, home });
  assert.equal(prepared.status, 'failed');
  assert.deepEqual(prepared.preview.refused.map((r) => r.repo), ['configs/tool/settings.json']);
  assert.throws(() => commitSave(prepared, { approval: prepared.preview.digest }), (e) => e.code === 'blocked');
  assert.equal(existsSync(path.join(dataRoot, 'configs')), false);
});

test('a file that keeps changing never yields a successful save', async (t) => {
  const { home, dataRoot } = machine(t, { '.tool/settings.json': '{}', '.tool/rules/a.rules': 'x' });
  writeManifest(dataRoot);
  const target = path.join(home, '.tool/settings.json');
  // A writer that lands between every pair of reads of the file, as a busy process would.
  let n = 0;
  const io = { statSync, readFileSync: (f, ...rest) => { if (f === target) writeFileSync(target, '{"n":' + n++ + '}'); return readFileSync(f, ...rest); } };
  const prepared = await prepareSave({ dataRoot, profile, home, retries: 2, io });
  assert.equal(prepared.status, 'conflict');
  assert.deepEqual(prepared.preview.conflicts.map((c) => c.repo), ['configs/tool/settings.json']);
  assert.throws(() => commitSave(prepared, { approval: prepared.preview.digest }), (e) => e.code === 'blocked');
  assert.equal(existsSync(path.join(dataRoot, 'configs')), false);
});

test('a file changed once during a save is read again and the save is coherent', async (t) => {
  const { home, dataRoot } = machine(t, { '.tool/settings.json': '{}', '.tool/rules/a.rules': 'x' });
  writeManifest(dataRoot);
  const target = path.join(home, '.tool/settings.json');
  let changed = false;
  const io = { statSync, readFileSync: (f, ...rest) => { const out = readFileSync(f, ...rest); if (f.endsWith('a.rules') && !changed) { changed = true; writeFileSync(target, '{"late":true}'); } return out; } };
  const prepared = await prepareSave({ dataRoot, profile, home, retries: 2, io });
  assert.equal(prepared.status, 'needs-consent');
  commitSave(prepared, { approval: prepared.preview.digest });
  assert.equal(readFileSync(path.join(dataRoot, 'configs/tool/settings.json'), 'utf8'), '{"late":true}');
});

// A file read again because it moved during the save keeps its omitted fields out, as the first
// read did; a reread once took the whole file, payment cards included.
test('a file read again after it moved still leaves out the fields it omits', async (t) => {
  const { home, dataRoot } = machine(t, { '.app/settings.json': JSON.stringify({ theme: 'dark', paymentUse: { cards: [{ last4: '4242' }] } }), '.app/rules/a.rules': 'x' });
  const p = { files: [{ repo: 'configs/app/settings.json', live: '{HOME}/.app/settings.json', omit: ['paymentUse.cards'] }], dirs: [{ repo: 'configs/app/rules', live: '{HOME}/.app/rules' }] };
  writeFileSync(path.join(dataRoot, 'manifest.json'), JSON.stringify(p, null, 2) + '\n');
  const target = path.join(home, '.app/settings.json');
  let changed = false;
  const io = { statSync, readFileSync: (f, ...rest) => { const out = readFileSync(f, ...rest); if (f.endsWith('a.rules') && !changed) { changed = true; writeFileSync(target, JSON.stringify({ theme: 'light', paymentUse: { cards: [{ last4: '4242' }] } })); } return out; } };
  const prepared = await prepareSave({ dataRoot, profile: p, home, retries: 2, io });
  commitSave(prepared, { approval: prepared.preview.digest });
  assert.deepEqual(JSON.parse(readFileSync(path.join(dataRoot, 'configs/app/settings.json'), 'utf8')), { theme: 'light', paymentUse: {} });
});

test('an optional file gone from the machine leaves the saved profile too', async (t) => {
  const { home, dataRoot } = machine(t, { '.tool/settings.json': '{}', '.tool/optional.json': '{"a":1}', '.tool/rules/a.rules': 'x' });
  writeManifest(dataRoot);
  const first = await prepareSave({ dataRoot, profile, home });
  commitSave(first, { approval: first.preview.digest });
  assert.ok(existsSync(path.join(dataRoot, 'configs/tool/optional.json')));
  rmSync(path.join(home, '.tool/optional.json'));
  const second = await prepareSave({ dataRoot, profile, home });
  assert.deepEqual(second.preview.changes.map((c) => [c.path, c.after]), [['configs/tool/optional.json', null]]);
  commitSave(second, { approval: second.preview.digest });
  assert.equal(existsSync(path.join(dataRoot, 'configs/tool/optional.json')), false);
});

test('a linked profile directory stays a link after a save writes through it', async (t) => {
  const { home, dataRoot } = machine(t, { '.tool/settings.json': '{}', '.tool/rules/a.rules': 'x' });
  writeManifest(dataRoot);
  const source = tmp(t, 'linked-source');
  symlinkSync(source, path.join(dataRoot, 'configs'), 'junction');
  const prepared = await prepareSave({ dataRoot, profile, home });
  commitSave(prepared, { approval: prepared.preview.digest });
  assert.equal(lstatSync(path.join(dataRoot, 'configs')).isSymbolicLink(), true);
  assert.ok(existsSync(path.join(source, 'tool/settings.json')));
});

test('session records join only under an enabled policy and inside the window', async (t) => {
  const { home, dataRoot } = machine(t, { '.tool/settings.json': '{}', '.tool/rules/a.rules': 'x' });
  writeManifest(dataRoot);
  const sessions = path.join(home, 'sessions');
  mkdirSync(sessions);
  const now = Date.now();
  const write = (name, id, ageDays) => { const f = path.join(sessions, name); writeFileSync(f, JSON.stringify({ sessionId: id }) + '\n'); const d = new Date(now - ageDays * 86_400_000); utimesSync(f, d, d); };
  write('inside.jsonl', 'in', 1);
  write('outside.jsonl', 'out', 60);
  const records = { sources: [{ id: 'tool', roots: [sessions] }], window: { maxAgeDays: 30 }, now, env: {} };
  const off = await prepareSave({ dataRoot, profile, home, records, policy: { collection: 'disabled' } });
  assert.equal(off.preview.changes.some((c) => c.path.startsWith('records/')), false);
  const on = await prepareSave({ dataRoot, profile, home, records, policy: { collection: 'enabled' } });
  assert.deepEqual(on.preview.changes.filter((c) => c.path.startsWith('records/')).map((c) => c.path), ['records/tool/inside.jsonl']);
});

test('identity, login and key-store files are never saved, whatever a profile calls them', async (t) => {
  const { home, dataRoot } = machine(t, { '.tool/settings.json': '{}', '.tool/rules/a.rules': 'x' });
  for (const [rel, text] of [['.gnupg/gpg-agent.conf', 'default-cache-ttl 600'], ['.secrets/identity.json', '{"name":"x"}'], ['.secrets/logins.json', '{}'], ['.codex/auth.json', '{}'], ['.ssh/id_ed25519', 'k'], ['.tool/rules/signing.key', 'k']]) { mkdirSync(path.dirname(path.join(home, rel)), { recursive: true }); writeFileSync(path.join(home, rel), text); }
  const files = [['configs/gnupg/gpg-agent.conf', '.gnupg/gpg-agent.conf'], ['configs/me/identity.json', '.secrets/identity.json'], ['configs/me/logins.json', '.secrets/logins.json'], ['configs/codex/auth.json', '.codex/auth.json'], ['configs/ssh/id_ed25519', '.ssh/id_ed25519']].map(([repo, rel]) => ({ repo, live: '{HOME}/' + rel }));
  const p = { files, dirs: [{ repo: 'configs/tool/rules', live: '{HOME}/.tool/rules' }] };
  writeFileSync(path.join(dataRoot, 'manifest.json'), JSON.stringify(p));
  const prepared = await prepareSave({ dataRoot, profile: p, home, includeSecrets: true });
  assert.deepEqual(prepared.preview.refused.map((r) => r.repo).sort(), ['configs/codex/auth.json', 'configs/gnupg/gpg-agent.conf', 'configs/me/identity.json', 'configs/me/logins.json', 'configs/ssh/id_ed25519', 'configs/tool/rules/signing.key']);
  assert.deepEqual(prepared.preview.changes.map((c) => c.path), ['configs/tool/rules/a.rules'], 'only the ordinary file is saved');
});

