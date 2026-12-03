import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { collectRecords } from '../src/collect.mjs';
import { builtinRegistry, loadSupport, supportCell } from '../src/inventory.mjs';
import { applyOperation, declarationFor, preflight } from '../src/lifecycle.mjs';
import { addRecords, complete, withdraw } from '../src/pending.mjs';
import { authStatus, parseVersion, platformKey, recordSource, routeOf } from '../adapters/claude-code/adapter.mjs';
import { EXE, machine as fakeMachine, releases } from './fixtures/fake-claude.mjs';

const win = process.platform === 'win32';

const machine = (t, opts) => fakeMachine(tmp(t, 'home'), opts);

function tmp(t, label) {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'agenv-cc-' + label + '-'));
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }));
  return dir;
}

test('each installed copy is attributed to the route that owns it', () => {
  const home = win ? 'D:\\Profiles\\pat' : '/srv/profiles/pat';
  const j = (...p) => (win ? path.win32.join(home, ...p) : path.posix.join(home, ...p));
  assert.equal(routeOf(j('.local', 'bin', EXE), home), 'native');
  assert.equal(routeOf(j('.local', 'share', 'claude', 'versions', '2.1.317'), home), 'native');
  assert.equal(routeOf('D:\\Profiles\\pat\\AppData\\Local\\AnthropicClaude\\claude.exe', 'D:\\Profiles\\pat'), 'desktop');
  assert.equal(routeOf('D:\\Profiles\\pat\\AppData\\Roaming\\npm\\node_modules\\@anthropic-ai\\claude-code\\cli.js', 'D:\\Profiles\\pat'), 'npm');
  assert.equal(routeOf('/opt/homebrew/Caskroom/claude-code/2.1.317/claude', '/srv/profiles/pat'), 'homebrew');
  assert.equal(parseVersion('2.1.317 (Claude Code)\n'), '2.1.317');
  assert.equal(parseVersion('Claude 1.0.0'), null, 'the desktop app is not Claude Code');
  assert.deepEqual([platformKey('win32', 'x64'), platformKey('linux', 'arm64', true), platformKey('darwin', 'arm64')], ['win32-x64', 'linux-arm64-musl', 'darwin-arm64']);
});

test('a desktop-app claude first on PATH is reported and never started; the Claude Code copy behind it counts', async (t) => {
  const m = machine(t, { desktopFirst: true, mode: 'shim' });
  const cc = (await builtinRegistry()).get('claude-code');
  const seen = await cc.detect(m.ctx);
  assert.deepEqual([seen.installed, seen.executable, seen.route?.version, seen.route?.manager], [true, true, '2.1.317', 'native']);
  const desk = seen.ambiguities.find((a) => a.kind === 'desktop-command');
  assert.ok(desk?.first, JSON.stringify(seen.ambiguities));
  assert.match(desk.reason, /ahead of Claude Code/);
  assert.equal(existsSync(m.env.FAKE_MARK), false, 'the desktop app was never started');
  const alone = machine(t, { native: false, mode: 'shim' });
  const none = await cc.detect(alone.ctx);
  assert.deepEqual([none.installed, existsSync(alone.env.FAKE_MARK)], [false, false]);
});

test('a copy another route owns is a conflict, never a second install, and a stale copy is an update', async (t) => {
  const m = machine(t);
  const cc = (await builtinRegistry()).get('claude-code');
  const npmCopy = { installed: true, route: { manager: 'npm', realPath: path.join(m.home, 'npm', 'node_modules', '@anthropic-ai', 'claude-code', 'cli.js'), version: '2.1.300' } };
  const pf = await preflight(cc, 'update', m.ctx, { version: '2.1.317' }, npmCopy);
  assert.deepEqual([pf.blocked?.status, pf.blocked?.code], ['conflict', 'foreign-install']);
  assert.match(pf.blocked.reason, /installed by npm/);
});

test('the native route checks the binary against the release manifest and counts only a fresh launch at the pin', async (t) => {
  const m = machine(t, { native: false, extra: { FAKE_VERSION: '2.1.317' } });
  const cc = (await builtinRegistry()).get('claude-code');
  const rel = releases('2.1.317');
  const freshLaunch = async () => {
    const f = path.join(m.nativeBin, EXE);
    return existsSync(f) ? { status: 'satisfied', selected: f, versionText: '2.1.317 (Claude Code)' } : { status: 'failed', reason: 'a fresh launch does not find claude' };
  };
  const ctx = { ...m.ctx, fetchImpl: rel.fetchImpl, cacheDir: path.join(m.home, 'cache'), freshLaunch };
  const out = await applyOperation(cc, 'install', ctx, { version: '2.1.317' }, { observation: { installed: false } });
  assert.equal(out.status, 'changed', out.summary);
  assert.equal(readFileSync(path.join(m.nativeBin, 'installed-version'), 'utf8'), '2.1.317', 'the downloaded binary ran claude install <version>');
  assert.ok(rel.requests.some((u) => u.endsWith('/2.1.317/manifest.json')));
  const wrong = await applyOperation(cc, 'install', { ...ctx, freshLaunch: async () => ({ status: 'satisfied', selected: path.join(m.desktopBin, EXE), versionText: '' }) }, { version: '2.1.317' }, { observation: { installed: false } });
  assert.equal(wrong.status, 'failed', 'a fresh launch that starts the desktop app is not Claude Code');
  const m2 = machine(t, { native: false });
  const bad = releases('2.1.317', { corrupt: true });
  const failed = await applyOperation(cc, 'install', { ...m2.ctx, fetchImpl: bad.fetchImpl, cacheDir: path.join(m2.home, 'cache'), freshLaunch }, { version: '2.1.317' }, { observation: { installed: false } });
  assert.deepEqual([failed.status, failed.code], ['failed', 'digest-mismatch']);
  assert.equal(existsSync(path.join(m2.nativeBin, 'installed-version')), false, 'a binary that fails its digest never runs');
});

test('auth names the provider route and its recovery step and never touches the credential store', async (t) => {
  for (const [provider, pattern] of [['firstParty', /claude auth login/], ['bedrock', /AWS credentials/], ['vertex', /gcloud auth/]]) {
    const m = machine(t, { extra: { FAKE_LOGGED_IN: '0', FAKE_PROVIDER: provider } });
    mkdirSync(path.join(m.home, '.claude'), { recursive: true });
    const canary = 'AGENV_CANARY_' + 'CRED7Q2';
    writeFileSync(path.join(m.home, '.claude', '.credentials.json'), JSON.stringify({ token: canary }));
    const s = await authStatus(m.ctx, path.join(m.nativeBin, EXE));
    assert.deepEqual([s.status, s.provider], ['needs-auth', provider]);
    assert.match(s.recovery, pattern);
    assert.ok(!JSON.stringify(s).includes(canary));
    assert.equal(readFileSync(path.join(m.home, '.claude', '.credentials.json'), 'utf8'), JSON.stringify({ token: canary }));
  }
  const ok = machine(t, { extra: { FAKE_LOGGED_IN: '1' } });
  assert.deepEqual((await authStatus(ok.ctx, path.join(ok.nativeBin, EXE))).recovery, null);
  const cc = (await builtinRegistry()).get('claude-code');
  const pf = await preflight(cc, 'auth', ok.ctx, {}, null);
  assert.deepEqual([pf.blocked?.status, pf.blocked?.code], ['needs-auth', 'user-auth']);
});

test('sessions in an explicit root and the environment-selected root appear once, and a failed root stays visible', async (t) => {
  const home = tmp(t, 'rec');
  const projects = path.join(home, '.claude', 'projects', 'repo');
  mkdirSync(projects, { recursive: true });
  const line = (id) => JSON.stringify({ sessionId: id, type: 'user' }) + '\n';
  writeFileSync(path.join(projects, 'a.jsonl'), line('s-1'));
  const alias = path.join(home, 'alias');
  symlinkSync(path.join(home, '.claude'), alias, win ? 'junction' : 'dir');
  const other = path.join(home, 'other', 'projects', 'repo');
  mkdirSync(other, { recursive: true });
  writeFileSync(path.join(other, 'copy.jsonl'), line('s-1'));
  writeFileSync(path.join(other, 'b.jsonl'), line('s-2'));
  // A clean scheduler environment: nothing but what is passed.
  const env = { CLAUDE_CONFIG_DIR: alias };
  // collectRecords reads roots through their real path, so the planted failure matches that path.
  mkdirSync(path.join(home, 'unreadable', 'projects'), { recursive: true });
  const failing = realpathSync.native(path.join(home, 'unreadable', 'projects'));
  const source = recordSource({ home }, [path.join(home, 'other', 'projects'), failing]);
  const io = { ...(await import('node:fs/promises')).default };
  const real = io.readdir;
  io.readdir = async (d, o) => { if (path.resolve(String(d)) === path.resolve(failing) || String(d).startsWith(failing)) throw Object.assign(new Error('EACCES: permission denied'), { code: 'EACCES' }); return real(d, o); };
  const r = await collectRecords({ sources: [source], window: { maxAgeDays: 30 }, now: Date.now(), policy: { collection: 'enabled' }, env, io });
  const ids = r.records.map((x) => x.identity).sort();
  assert.deepEqual(ids, ['s-1', 's-2'], 'one record per session across roots and aliases');
  assert.deepEqual(r.failures.map((f) => f.code), ['EACCES'], 'the failed root stays in the result');
  const state = tmp(t, 'state');
  const draft = addRecords(state, 'claude-sessions', r.records);
  withdraw(state, 'claude-sessions');
  assert.equal(addRecords(state, 'claude-sessions', r.records).refused, 'withdrawn');
  assert.equal(complete(state, 'claude-sessions', draft.selection).status, 'conflict', 'a withdrawn contribution is not published on retry');
});

test('every claude-code cell is explicit and agrees with what the adapter declares', async () => {
  const support = loadSupport();
  const cc = (await builtinRegistry()).get('claude-code');
  for (const os of support.os) for (const arch of support.arch) for (const operation of support.operations) {
    assert.ok(support.cells.some((c) => c.adapter === 'claude-code' && [os, '*'].includes(c.os) && [arch, '*'].includes(c.arch) && c.operation === operation), [os, arch, operation].join(' '));
    if (operation === 'detect') continue;
    const cell = supportCell(support, { adapter: 'claude-code', os, arch, operation });
    const decl = declarationFor(cc, operation, { windows: 'win32', macos: 'darwin', linux: 'linux' }[os]);
    assert.equal(['unsupported', 'not-applicable'].includes(cell.status), !decl.supported, [os, operation, cell.status].join(' '));
  }
});



