import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { collectRecords } from '../src/collect.mjs';
import { createRegistry } from '../src/adapters.mjs';
import { builtinRegistry, loadSupport, supportCell } from '../src/inventory.mjs';
import { applyOperation, declarationFor, planTools, preflight } from '../src/lifecycle.mjs';
import { planLoad } from '../src/load.mjs';
import { authStatus, parseVersion, providerRoute, recordSource, routeOf, sandboxReadiness } from '../adapters/codex/adapter.mjs';
import { CODEX, command, machine as fakeMachine } from './fixtures/fake-codex.mjs';

const win = process.platform === 'win32';
function tmp(t, label) {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'agenv-cx-' + label + '-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}
const machine = (t, extra) => fakeMachine(tmp(t, 'home'), extra);

test('each copy is attributed to its route, and a standalone copy beside an npm one is a reported collision', async (t) => {
  const ctx = { home: 'D:\\Profiles\\pat', env: {} };
  assert.equal(routeOf('D:\\Profiles\\pat\\.codex\\packages\\standalone\\releases\\0.166.0-x86_64-pc-windows-msvc\\codex.exe', ctx), 'standalone');
  assert.equal(routeOf('D:\\Profiles\\pat\\AppData\\Local\\Programs\\OpenAI\\Codex\\bin\\codex.exe', ctx), 'standalone');
  assert.equal(routeOf('D:\\Profiles\\pat\\AppData\\Roaming\\npm\\codex.cmd', ctx), 'npm');
  assert.equal(routeOf('/opt/homebrew/Caskroom/codex/0.166.0/codex', { home: '/srv/p', env: {} }), 'homebrew');
  assert.equal(parseVersion('codex-cli 0.166.0\n'), '0.166.0');
  const m = machine(t);
  const standalone = path.join(m.home, '.codex', 'packages', 'standalone', 'current');
  command(standalone, 'codex', CODEX);
  const npmBin = path.join(m.home, 'npm');
  command(npmBin, 'codex', CODEX);
  const seen = await (await builtinRegistry()).get('codex').detect({ ...m.ctx, env: { ...m.env, PATH: [standalone, npmBin, m.env.PATH].join(path.delimiter) } });
  assert.deepEqual([seen.installed, seen.executable, seen.route.version, seen.route.manager], [true, true, '0.166.0', 'standalone']);
  assert.ok(seen.ambiguities.some((a) => a.kind === 'collision' && a.detail.join(' ').includes('(npm)')), JSON.stringify(seen.ambiguities));
  const pf = await preflight((await builtinRegistry()).get('codex'), 'update', m.ctx, { version: '0.167.0' }, seen);
  assert.deepEqual([pf.blocked?.status, pf.blocked?.code], ['conflict', 'foreign-install'], 'the standalone copy is left to its own updater');
});

test('codex needs node, which brings npm: a machine without either plans node first and does not block on npm', async (t) => {
  const m = machine(t);
  const real = await builtinRegistry();
  const registry = createRegistry(['codex', 'node', 'git', 'pwsh'].map((id) => real.get(id)));
  // winget is all node's Windows route needs; npm is absent and arrives with node. Planned as
  // Windows on every runner, since a Windows temp path cannot be split as a POSIX PATH.
  const bin = tmp(t, 'bin');
  writeFileSync(path.join(bin, 'winget.exe'), '');
  const ctx = { ...m.ctx, env: { PATH: bin, PATHEXT: '.EXE' }, platform: 'win32', arch: 'x64' };
  const entries = await planTools({ registry, profile: { tools: [{ id: 'codex', version: '0.166.0' }] }, inventory: null, ctx });
  assert.deepEqual(entries.map((e) => [e.id, e.operation, e.after, e.preflight?.status]), [['codex', 'install', ['node'], 'planned'], ['node', 'install', [], 'planned']]);
  const planned = planLoad({ dataRoot: m.home, profile: { tools: [{ id: 'codex', version: '0.166.0' }] }, home: m.home, platform: 'win32', toolPlan: entries, support: loadSupport() });
  const byId = Object.fromEntries(planned.plan.actions.map((a) => [a.action.adapterId, a]));
  assert.deepEqual(byId.codex.dependsOn, [byId.node.action.actionId]);
});

test('install runs npm at the exact pin, puts its global bin on PATH, and counts only a fresh launch at the pin', async (t) => {
  const m = machine(t);
  const cx = (await builtinRegistry()).get('codex');
  writeFileSync(path.join(m.home, '.codex', 'config.toml'), 'model_provider = "proxy"\n[model_providers.proxy]\nbase_url = "http://127.0.0.1:8317/v1"\n');
  const out = await applyOperation(cx, 'install', m.ctx, { version: '0.166.0' }, { observation: { installed: false } });
  assert.equal(out.status, 'changed', out.summary);
  const calls = readFileSync(m.env.FAKE_LOG, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  assert.deepEqual(calls[0], ['install', '-g', '@openai/codex@0.166.0']);
  assert.deepEqual(m.added, [m.bin]);
  assert.deepEqual(providerRoute(m.ctx).provider, 'proxy');
  assert.equal(providerRoute(m.ctx).baseUrl, 'http://127.0.0.1:8317/v1');
  const touched = machine(t);
  writeFileSync(path.join(touched.home, '.codex', 'config.toml'), 'model_provider = "proxy"\n');
  touched.env.FAKE_TOUCH_CONFIG = path.join(touched.home, '.codex', 'config.toml');
  const bad = await applyOperation(cx, 'install', touched.ctx, { version: '0.166.0' }, { observation: { installed: false } });
  assert.equal(bad.status, 'failed');
  assert.match(bad.summary, /provider route was not preserved/);
});

test('a sandbox refusal is reported as a sandbox denial, never as a model failure, and auth names its recovery', async (t) => {
  const m = machine(t, { FAKE_SANDBOX: 'deny', FAKE_LOGGED_IN: '0' });
  const exe = command(path.join(m.home, 'bin'), 'codex', CODEX);
  const sb = await sandboxReadiness(m.ctx, exe);
  assert.equal(sb.status, 'sandbox-denied');
  assert.match(sb.reason, /CreateProcessAsUserW.*not a model or network failure/);
  assert.doesNotMatch(JSON.stringify(sb), /inference|model failed/i);
  const ok = machine(t, { FAKE_LOGGED_IN: '1' });
  assert.equal((await sandboxReadiness(ok.ctx, command(path.join(ok.home, 'bin'), 'codex', CODEX))).status, 'ready');
  const auth = await authStatus(m.ctx, exe);
  assert.deepEqual([auth.status, auth.provider], ['needs-auth', 'openai']);
  assert.match(auth.recovery, /codex login/);
  writeFileSync(path.join(m.home, '.codex', 'config.toml'), 'model_provider = "proxy"\n');
  assert.match((await authStatus(m.ctx, exe)).recovery, /proxy provider/);
  const signed = await authStatus(ok.ctx, command(path.join(ok.home, 'bin2'), 'codex', CODEX));
  assert.equal(signed.status, 'satisfied');
  const obs = await (await builtinRegistry()).get('codex').detect({ ...ok.ctx, env: { ...ok.env, PATH: path.join(ok.home, 'bin2') + path.delimiter + ok.env.PATH } });
  assert.equal(obs.inferenceVerified, null, '--version never claims inference');
});

test('sessions under CODEX_HOME and an explicit root appear once, a failed root stays visible', async (t) => {
  const home = tmp(t, 'rec');
  const sessions = path.join(home, '.codex', 'sessions', '2026', '11');
  mkdirSync(sessions, { recursive: true });
  const line = (id) => JSON.stringify({ type: 'session_meta', payload: { id } }) + '\n';
  writeFileSync(path.join(sessions, 'a.jsonl'), line('c-1'));
  const alias = path.join(home, 'alias');
  symlinkSync(path.join(home, '.codex'), alias, win ? 'junction' : 'dir');
  const archive = path.join(home, 'archive');
  mkdirSync(archive);
  writeFileSync(path.join(archive, 'dup.jsonl'), line('c-1'));
  writeFileSync(path.join(archive, 'b.jsonl'), line('c-2'));
  const r = await collectRecords({ sources: [recordSource({ home }, [archive, path.join(home, 'missing-root-is-skipped')])], window: { maxAgeDays: 30 }, now: Date.now(), policy: { collection: 'enabled' }, env: { CODEX_HOME: alias } });
  assert.deepEqual(r.records.map((x) => x.identity).sort(), ['c-1', 'c-2']);
});

test('every codex cell is explicit and agrees with what the adapter declares', async () => {
  const support = loadSupport();
  const cx = (await builtinRegistry()).get('codex');
  for (const os of support.os) for (const arch of support.arch) for (const operation of support.operations) {
    assert.ok(support.cells.some((c) => c.adapter === 'codex' && [os, '*'].includes(c.os) && [arch, '*'].includes(c.arch) && c.operation === operation), [os, arch, operation].join(' '));
    if (operation === 'detect') continue;
    const cell = supportCell(support, { adapter: 'codex', os, arch, operation });
    assert.equal(['unsupported', 'not-applicable'].includes(cell.status), !declarationFor(cx, operation, { windows: 'win32', macos: 'darwin', linux: 'linux' }[os]).supported, [os, operation].join(' '));
  }
});

