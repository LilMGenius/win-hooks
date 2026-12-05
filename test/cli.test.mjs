import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { run } from '../src/runtime.mjs';
import { matchesAllowlist } from '../scripts/package-check.mjs';

const bin = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'bin', 'agenv.mjs');
function tmp(t, label) {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'agenv-cli-' + label + '-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}
const put = (root, rel, text) => { mkdirSync(path.dirname(path.join(root, rel)), { recursive: true }); writeFileSync(path.join(root, rel), text); };

function world(t) {
  const home = tmp(t, 'home');
  const dataRoot = tmp(t, 'data');
  put(dataRoot, 'manifest.json', JSON.stringify({ files: [{ repo: 'configs/tool/settings.json', live: '{HOME}/.tool/settings.json', rewritePaths: true }], dirs: [] }));
  put(dataRoot, 'configs/tool/settings.json', '{"cache":"{{HOME_FS}}/.tool/cache"}');
  put(home, '.tool/settings.json', '{"cache":"old"}');
  const env = { ...process.env, HOME: home, USERPROFILE: home, AGENV_STATE_ROOT: path.join(home, 'state'), AGENV_DATA_ROOT: '' };
  delete env.AGENV_DATA_ROOT;
  const cli = async (...args) => {
    const r = await run({ executable: process.execPath, args: [bin, ...args], env, timeoutMs: 120_000 });
    return { exit: r.exit, out: r.stdout.text, err: r.stderr.text, json: args.includes('--json') ? JSON.parse(r.stdout.text) : null };
  };
  return { home, dataRoot, cli, env };
}

function digestTree(root) {
  const h = createHash('sha256');
  const walk = (d) => { for (const e of readdirSync(d, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) { const f = path.join(d, e.name); h.update(f); if (e.isDirectory()) walk(f); else h.update(readFileSync(f)); } };
  walk(root);
  return h.digest('hex');
}

test('help explains every command and malformed input exits 2', async (t) => {
  const { cli } = world(t);
  const help = await cli('--help');
  assert.equal(help.exit, 0);
  for (const c of ['init', 'save', 'load', 'doctor', '--approve', 'Exit codes']) assert.match(help.out, new RegExp(c));
  const version = await cli('--version');
  assert.equal(version.exit, 0);
  assert.equal(version.out.trim(), JSON.parse(readFileSync(path.join(path.dirname(bin), '..', 'package.json'), 'utf8')).version);
  assert.equal((await cli('--bogus')).exit, 2);
  assert.equal((await cli('fly')).exit, 2);
  assert.equal((await cli('load', '--jobs', '99')).exit, 2);
});

test('win-hooks hands its own words, flags and exit code to the win-hooks CLI the package ships', async (t) => {
  const { cli } = world(t);
  assert.match((await cli('--help')).out, /^  win-hooks  /m);
  // An unknown host is the CLI's own usage error on every platform, before it reads any host.
  const r = await cli('win-hooks', 'status', 'nosuchhost', '--changed-only');
  assert.equal(r.exit, 2);
  assert.match(r.err, /usage: win-hooks \[heal\|status\|patch\|watch\]/);
  // npx show-me-the-env win-hooks runs from the published package, so the CLI and every file it
  // starts must be in the npm payload.
  const root = path.join(path.dirname(bin), '..');
  const include = JSON.parse(readFileSync(path.join(root, 'packaging', 'allowlist.json'), 'utf8')).include;
  const shipped = ['bin', 'src', 'hooks'].flatMap((dir) => readdirSync(path.join(root, 'plugins', 'win-hooks', dir)).map((f) => 'plugins/win-hooks/' + dir + '/' + f));
  assert.ok(shipped.includes('plugins/win-hooks/bin/win-hooks.mjs'));
  for (const f of shipped) assert.ok(matchesAllowlist(f, include), f + ' is not in the npm package');
});

test('win-hooks patch runs from a marketplace cache without npm dependencies', async (t) => {
  const cache = tmp(t, 'plugin');
  const home = tmp(t, 'patch-home');
  const root = path.dirname(path.dirname(bin));
  for (const entry of ['bin', 'adapters', 'manifest.json', 'package.json', 'plugins/win-hooks', 'src']) {
    cpSync(path.join(root, entry), path.join(cache, entry), { recursive: true });
  }
  const env = { ...process.env, HOME: home, USERPROFILE: home };
  const result = await run({ executable: process.execPath, args: [path.join(cache, 'bin/agenv.mjs'), 'win-hooks', 'patch', 'claude'], env, timeoutMs: 30_000 });
  assert.equal(result.exit, 0, result.stderr.text);
  assert.match(result.stdout.text + result.stderr.text, process.platform === 'win32' ? /healthy/ : /not Windows/);
});

test('a command that needs a profile without one exits 2 and names the fix', async (t) => {
  const { cli } = world(t);
  const r = await cli('load');
  assert.equal(r.exit, 2);
  assert.match(r.out + r.err, /--data-root|AGENV_DATA_ROOT/);
});

test('load plans, refuses a declined or wrong approval, applies the approved plan, then has nothing to do', async (t) => {
  const { cli, dataRoot, home } = world(t);
  const plan = await cli('load', '--data-root', dataRoot, '--json');
  assert.equal(plan.exit, 3);
  assert.equal(plan.json.plan.actions.length, 1);
  assert.equal(readFileSync(path.join(home, '.tool/settings.json'), 'utf8'), '{"cache":"old"}');
  const wrong = await cli('load', '--data-root', dataRoot, '--approve', 'f'.repeat(64), '--json');
  assert.equal(wrong.exit, 3);
  assert.equal(readFileSync(path.join(home, '.tool/settings.json'), 'utf8'), '{"cache":"old"}');
  const applied = await cli('load', '--data-root', dataRoot, '--approve', plan.json.plan.digest, '--json');
  assert.equal(applied.exit, 0);
  assert.deepEqual(applied.json.results.map((r) => r.actionId), plan.json.plan.actions.map((a) => a.actionId));
  assert.equal(readFileSync(path.join(home, '.tool/settings.json'), 'utf8'), '{"cache":"' + home.replaceAll('\\', '/') + '/.tool/cache"}');
  const again = await cli('load', '--data-root', dataRoot, '--json');
  assert.deepEqual([again.exit, again.json.status, again.json.plan.actions.length], [0, 'satisfied', 0]);
});

test('save previews, writes only with its digest, then is a no-op', async (t) => {
  const { cli, dataRoot, home } = world(t);
  writeFileSync(path.join(home, '.tool/settings.json'), '{"cache":"' + path.join(home, 'x').replaceAll('\\', '\\\\') + '"}');
  const before = digestTree(dataRoot);
  const preview = await cli('save', '--data-root', dataRoot, '--json');
  assert.equal(preview.exit, 3);
  assert.equal(digestTree(dataRoot), before);
  const done = await cli('save', '--data-root', dataRoot, '--approve', preview.json.preview.digest, '--json');
  assert.equal(done.exit, 0);
  assert.equal(readFileSync(path.join(dataRoot, 'configs/tool/settings.json'), 'utf8').includes(home), false);
  const again = await cli('save', '--data-root', dataRoot, '--json');
  assert.deepEqual([again.exit, again.json.status], [0, 'satisfied']);
});

test('doctor changes nothing and reports in the shared shape', async (t) => {
  const { cli, home, dataRoot } = world(t);
  const before = digestTree(home);
  const r = await cli('doctor', '--data-root', dataRoot, '--json');
  assert.ok([0, 5].includes(r.exit));
  assert.equal(r.json.command, 'doctor');
  assert.ok(['satisfied', 'failed'].includes(r.json.status));
  assert.ok(Array.isArray(r.json.problems));
  assert.equal(r.json.status === 'failed', r.json.problems.length > 0);
  assert.equal(digestTree(home), before);
  assert.equal(existsSync(path.join(home, 'state')), false);
});

test('init writes a new profile once and recommends missing prerequisites without one', async (t) => {
  const { cli } = world(t);
  const target = path.join(tmp(t, 'new'), '.agenv');
  const first = await cli('init', '--data-root', target, '--select', 'git', '--json');
  assert.deepEqual([first.exit, first.json.status], [0, 'changed']);
  const manifest = JSON.parse(readFileSync(path.join(target, 'manifest.json'), 'utf8'));
  assert.deepEqual(manifest.tools.map((x) => x.id), ['git']);
  const second = await cli('init', '--data-root', target, '--json');
  assert.deepEqual([second.exit, second.json.status], [0, 'satisfied']);
  const bare = await cli('init', '--json');
  assert.equal(bare.exit, 0);
  assert.ok(Array.isArray(bare.json.recommendations));
  assert.equal((await cli('init', '--select', 'no-such-tool')).exit, 2);
});

test('a load approved with another digest exits 3 and leaves no state root behind', async (t) => {
  const { home, dataRoot, cli } = world(t);
  const before = digestTree(home);
  const declined = await cli('load', '--data-root', dataRoot, '--approve', '0'.repeat(64), '--json');
  assert.equal(declined.exit, 3);
  assert.equal(existsSync(path.join(home, 'state')), false, 'a refused approval creates no journal or state directory');
  assert.equal(digestTree(home), before);
});


test('catalog lists the founder profile, and adopt and follow change nothing without approval', async (t) => {
  const { home, cli } = world(t);
  const listed = await cli('catalog', '--json');
  assert.equal(listed.exit, 0);
  assert.equal(listed.json.entries[0].id, 'lilmgenius-agent-setup');
  const proposed = await cli('adopt', '--profile', 'lilmgenius-agent-setup', '--json');
  assert.equal(proposed.exit, 3);
  assert.match(proposed.json.plan.digest, /^[0-9a-f]{64}$/);
  const refused = await cli('adopt', '--profile', 'lilmgenius-agent-setup', '--approve', '0'.repeat(64), '--json');
  assert.equal(refused.exit, 3);
  assert.equal(existsSync(path.join(home, 'state')), false, 'neither proposing nor a refused approval creates state');
  assert.equal((await cli('follow', '--profile', 'lilmgenius-agent-setup')).exit, 2, 'following needs an adoption first');
  assert.equal((await cli('adopt', '--profile', 'no-such-profile')).exit, 2);
});


test('contribute drafts without sending, and a send needs the exact preview', async (t) => {
  const { cli } = world(t);
  const drafted = await cli('contribute', '--adapter', 'ghostty', '--os', 'linux', '--operation', 'install', '--kind', 'gap', '--json');
  assert.equal(drafted.exit, 0, 'a written draft is done; sending is its own step');
  assert.equal(drafted.json.draft.kind, 'issue');
  const wrong = await cli('contribute', '--send', drafted.json.draft.id, '--approve', '0'.repeat(64), '--json');
  assert.equal(wrong.exit, 3, 'a wrong preview sends nothing');
  assert.equal((await cli('contribute', '--withdraw', drafted.json.draft.id, '--json')).exit, 0);
  assert.equal((await cli('contribute', '--send', drafted.json.draft.id, '--approve', drafted.json.draft.preview)).exit, 4, 'withdrawn is never sent');
  assert.equal((await cli('contribute', '--adapter', 'codex', '--os', 'windows', '--operation', 'auth', '--kind', 'misconfiguration', '--json')).json.route.kind, 'doctor');
});

