import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { commandAdapter, createRegistry, launchCommand } from '../src/adapters.mjs';
import { builtinRegistry, loadSupport, supportCell } from '../src/inventory.mjs';
import { applyOperation, declarationFor, executorAdapter, lifecycleAdapter, planTools, preflight, versionMatches } from '../src/lifecycle.mjs';
import { upstreamOf } from '../src/managers.mjs';
import { compilePlan } from '../src/planner.mjs';
import { execute } from '../src/executor.mjs';
import { planLoad } from '../src/load.mjs';
import { fakeAdapter, fakeCommand, world as fakeWorld } from './fixtures/fake-manager.mjs';
import { sandboxHome } from './helpers/sandbox.mjs';
import { parseVersion as gitVersion } from '../adapters/git/adapter.mjs';
import { wingetVersion } from '../adapters/pwsh/adapter.mjs';

const OSES = ['windows', 'macos', 'linux'];

function tmp(t, label) {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'agenv-life-' + label + '-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

const world = (t, extra) => fakeWorld(tmp(t, 'w'), extra);

test('an install runs the route argv and counts only when a fresh launch starts the pinned version', async (t) => {
  const w = world(t);
  const a = fakeAdapter();
  const before = await a.detect(w.ctx);
  assert.equal(before.installed, false, 'the caller PATH never sees the fresh directory');
  const out = await applyOperation(a, 'install', w.ctx, { version: '1.2.3' });
  assert.equal(out.status, 'changed', out.summary);
  assert.match(out.summary, /faketool 1\.2\.3 starts from a fresh launch/);
  assert.deepEqual(w.calls(), [['install', 'faketool', '--version', '1.2.3']]);
});

test('a manager that installs another version, or a fresh launch that finds nothing, is a failure', async (t) => {
  const w = world(t, { FAKE_SHIP: '9.9.9' });
  const out = await applyOperation(fakeAdapter(), 'install', w.ctx, { version: '1.2.3' });
  assert.equal(out.status, 'failed');
  assert.equal(out.code, 'version-mismatch');
  const w2 = world(t);
  const out2 = await applyOperation(fakeAdapter(), 'install', { ...w2.ctx, freshLaunch: async () => ({ status: 'unverified', reason: 'no signed-in desktop session' }) }, { version: '1.2.3' });
  assert.equal(out2.status, 'failed');
  assert.equal(out2.code, 'launch-unverified');
});

test('a denied privilege is reported as such and nothing claims success', async (t) => {
  const w = world(t, { FAKE_DENY: '1' });
  const out = await applyOperation(fakeAdapter(), 'install', w.ctx, { version: '1.2.3' });
  assert.equal(out.status, 'failed');
  assert.equal(out.code, 'privilege-denied');
  assert.match(out.summary, /without the rights it needs/);
});

test('a missing manager blocks before anything runs and names how to get it', async (t) => {
  const w = world(t);
  const git = (await builtinRegistry()).get('git');
  const ctx = { ...w.ctx, platform: 'win32', env: { PATH: w.bin, PATHEXT: '.EXE' } };
  const pf = await preflight(git, 'install', ctx, { version: '2.47.1' }, { installed: false });
  assert.equal(pf.status, 'blocked');
  assert.deepEqual([pf.blocked.status, pf.blocked.code], ['failed', 'missing-manager']);
  assert.match(pf.blocked.reason, /winget is not on PATH.*App Installer/);
  assert.deepEqual(w.calls(), []);
});

test('an existing copy another installer owns is a conflict, never a second install', async (t) => {
  const w = world(t);
  const a = fakeAdapter({ owner: 'vendor-installer' });
  const seen = { installed: true, route: { manager: 'npm', realPath: path.join(w.root, 'npm', 'faketool'), version: '0.9.0' } };
  const pf = await preflight(a, 'install', w.ctx, { version: '1.2.3' }, seen);
  assert.deepEqual([pf.blocked?.status, pf.blocked?.code], ['conflict', 'foreign-install']);
  const out = await applyOperation(a, 'install', w.ctx, { version: '1.2.3' }, { observation: seen });
  assert.equal(out.status, 'conflict');
  assert.deepEqual(w.calls(), [], 'the manager never ran');
});

test('node refuses a version it carries no digest for, before downloading anything', async (t) => {
  const node = (await builtinRegistry()).get('node');
  const ctx = { platform: 'linux', arch: 'x64', home: tmp(t, 'h'), env: { PATH: path.dirname(process.execPath) } };
  const pf = await preflight(node, 'install', ctx, { version: '0.0.1' }, { installed: false });
  assert.deepEqual([pf.blocked?.status, pf.blocked?.code], ['unsupported', 'no-digest']);
  const ok = declarationFor(node, 'install', 'linux').plan(ctx, { version: '24.22.1' });
  assert.equal(ok[0].fetch.sha256, '6c172a9ab6718f7b801fb5a7bd486af2ee5e32758086a04b84fcce2aa77095e6');
  assert.ok(ok[2].run.includes(path.join(ctx.home, '.local', 'share', 'agenv', 'tools', 'node', 'v24.22.1')));
});

test('a missing prerequisite becomes an action the tool waits for, and nothing unneeded is planned', async (t) => {
  const w = world(t);
  const base = fakeAdapter();
  const needy = fakeAdapter({ id: 'needy', requires: ['faketool'] });
  const real = await builtinRegistry();
  const registry = createRegistry([base, needy, ...['git', 'node', 'pwsh'].map((id) => real.get(id))]);
  const profile = { tools: [{ id: 'needy', version: '2.0.0' }] };
  const entries = await planTools({ registry, profile, inventory: null, ctx: w.ctx });
  assert.deepEqual(entries.map((e) => [e.id, e.operation, e.after]), [['faketool', 'install', []], ['needy', 'install', ['faketool']]]);
  assert.ok(!entries.some((e) => ['git', 'node', 'pwsh'].includes(e.id)), 'prerequisites nobody needs stay out');
  const planned = planLoad({ dataRoot: w.root, profile, home: w.root, toolPlan: entries, support: loadSupport() });
  const [first, second] = planned.plan.actions;
  assert.equal(first.action.adapterId, 'faketool');
  assert.deepEqual(second.dependsOn, [first.action.actionId]);
  // With the prerequisite already present, only the tool itself is planned.
  await applyOperation(base, 'install', w.ctx, { version: '1.0.0' });
  const present = await planTools({ registry, profile, inventory: null, ctx: { ...w.ctx, env: { ...w.ctx.env, PATH: w.fresh + path.delimiter + w.ctx.env.PATH } } });
  assert.deepEqual(present.map((e) => e.id), ['needy']);
});

test('a blocked action is shown in the plan and reported, and its dependents do not run', async (t) => {
  const root = tmp(t, 'x');
  const desired = [
    { id: 'tool:a', adapterId: 'faketool', operation: 'install', inputs: { version: '1.0.0' }, writes: ['package:a'], block: { status: 'conflict', code: 'foreign-install', reason: 'owned by npm' } },
    { id: 'tool:b', adapterId: 'faketool', operation: 'install', inputs: { version: '1.0.0' }, writes: ['package:b'], after: ['tool:a'] },
  ];
  const { plan } = compilePlan({ profileRevision: null, platform: { os: 'linux', arch: 'x64' }, desired, support: loadSupport() });
  assert.equal(plan.actions[0].requires, 'blocked');
  assert.deepEqual(plan.actions[0].blocked, { status: 'conflict', code: 'foreign-install', reason: 'owned by npm' });
  let applied = 0;
  const adapter = { observe: async (keys) => Object.fromEntries(keys.map((k) => [k, null])), apply: async () => { applied++; return { status: 'changed' }; } };
  const out = await execute({ plan, adapters: { faketool: adapter }, lockRoot: path.join(root, 'locks'), consented: true });
  assert.deepEqual(out.results.map((r) => r.status), ['conflict', 'failed']);
  assert.equal(applied, 0);
  assert.notEqual(out.exitCode, 0);
});

test('the executor adapter plans against the detected state, so a copy that appears later is a conflict', async (t) => {
  const w = world(t);
  const a = fakeAdapter();
  const ex = executorAdapter(a, w.ctx);
  const before = await ex.observe(['package:faketool']);
  await applyOperation(a, 'install', w.ctx, { version: '1.0.0' });
  const after = await executorAdapter(a, { ...w.ctx, env: { ...w.ctx.env, PATH: w.fresh + path.delimiter + w.ctx.env.PATH } }).observe(['package:faketool']);
  assert.notEqual(before['package:faketool'], after['package:faketool']);
});

test('under a single-executable build a batch shim runs on the Node found on PATH, or stays ambiguous', async (t) => {
  const dir = tmp(t, 'sea');
  fakeCommand(dir, 'shimmed', 'console.log("shimmed 1.0.0")');
  writeFileSync(path.join(dir, 'shimmed2.cmd'), '@"%dp0%\\shimmed.cjs" %*\r\n');
  const shim = path.join(dir, 'shimmed2.cmd');
  const none = await launchCommand(shim, ['--version'], { isSea: true, env: { PATH: dir, PATHEXT: '.EXE' }, platform: 'win32' });
  assert.equal(none.ambiguity?.kind, 'batch-shim');
  assert.match(none.ambiguity.detail, /none is on PATH/);
  const nodeDir = tmp(t, 'nodebin');
  const fakeNode = path.join(nodeDir, 'node.exe');
  writeFileSync(fakeNode, '');
  const found = await launchCommand(shim, ['--version'], { isSea: true, env: { PATH: nodeDir, PATHEXT: '.EXE' }, platform: 'win32' });
  assert.equal(found.executable, fakeNode);
  assert.deepEqual(found.args, [path.join(dir, 'shimmed.cjs'), '--version']);
  const plain = await launchCommand(shim, [], { isSea: false });
  assert.equal(plain.executable, process.execPath);
});

test('every lifecycle adapter has an explicit cell for each os, arch and operation that agrees with its declarations', async () => {
  const support = loadSupport();
  const registry = await builtinRegistry();
  const life = registry.ids().filter((id) => registry.get(id).lifecycle);
  for (const id of ['git', 'node', 'pwsh', 'cli-proxy-api']) assert.ok(life.includes(id), id + ' is not a lifecycle adapter');
  for (const id of life) for (const os of OSES) for (const arch of support.arch) for (const operation of support.operations) {
    const own = support.cells.filter((c) => c.adapter === id && (c.os === os || c.os === '*') && (c.arch === arch || c.arch === '*') && c.operation === operation);
    assert.ok(own.length, 'no cell of its own for ' + [id, os, arch, operation].join(' '));
    if (operation === 'detect') continue;
    const cell = supportCell(support, { adapter: id, os, arch, operation });
    const decl = declarationFor(registry.get(id), operation, { windows: 'win32', macos: 'darwin', linux: 'linux' }[os]);
    const closed = ['unsupported', 'not-applicable'].includes(cell.status);
    assert.equal(closed, !decl.supported, [id, os, operation, cell.status].join(' '));
  }
});

test('version strings: pins match at component boundaries and each manager is read the way it prints', () => {
  assert.ok(versionMatches('2.47.1', '2.47'));
  assert.ok(!versionMatches('2.471.0', '2.47'));
  assert.equal(gitVersion('git version 2.47.1.windows.2'), '2.47.1.2');
  assert.equal(gitVersion('git version 2.47.1.windows.1'), '2.47.1');
  assert.equal(gitVersion('git version 2.43.0'), '2.43.0');
  assert.equal(wingetVersion('7.6.9'), '7.6.9.0');
  assert.equal(upstreamOf('1:2.43.0-1ubuntu7.3'), '2.43.0');
  assert.equal(upstreamOf('(none)'), null);
});



test('a folder inside the temp directory is never written to the real PATH', async () => {
  const { runSteps } = await import('../src/lifecycle.mjs');
  const dir = path.join(os.tmpdir(), 'agenv-path-guard', 'bin');
  const writes = [];
  const windowsPath = { readPath: () => ({ user: { value: '' } }), writePath: (...a) => writes.push(a), planPath: ({ current, entries }) => ({ changed: true, value: [...entries, current].join(';') }) };
  await assert.rejects(runSteps([{ pathAdd: dir }], { env: process.env, platform: 'win32', home: os.homedir(), windowsPath }), (e) => e.code === 'temp-path');
  assert.deepEqual(writes, []);
});


test('npm 11 npm.cmd, which names its script in a variable, starts that script under the Node beside it', async (t) => {
  const { mkdtempSync, rmSync, writeFileSync, mkdirSync } = await import('node:fs');
  const dir = mkdtempSync(path.join(os.tmpdir(), 'agenv-npm11-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  mkdirSync(path.join(dir, 'node_modules', 'npm', 'bin'), { recursive: true });
  writeFileSync(path.join(dir, 'node.exe'), '');
  writeFileSync(path.join(dir, 'npm.cmd'), ':: Created by npm, please don\'t edit manually.\r\n@ECHO OFF\r\nSETLOCAL\r\nSET "NODE_EXE=%~dp0\\node.exe"\r\nIF NOT EXIST "%NODE_EXE%" (\r\n  SET "NODE_EXE=node"\r\n)\r\nSET "NPM_PREFIX_JS=%~dp0\\node_modules\\npm\\bin\\npm-prefix.js"\r\nSET "NPM_CLI_JS=%~dp0\\node_modules\\npm\\bin\\npm-cli.js"\r\nFOR /F "delims=" %%F IN (\'CALL "%NODE_EXE%" "%NPM_PREFIX_JS%"\') DO (\r\n  SET "NPM_PREFIX_NPM_CLI_JS=%%F\\node_modules\\npm\\bin\\npm-cli.js"\r\n)\r\n"%NODE_EXE%" "%NPM_CLI_JS%" %*\r\n');
  const { launchCommand } = await import('../src/adapters.mjs');
  const l = await launchCommand(path.join(dir, 'npm.cmd'), ['--version'], {});
  assert.deepEqual([l.executable, l.args], [path.join(dir, 'node.exe'), [path.join(dir, 'node_modules', 'npm', 'bin', 'npm-cli.js'), '--version']]);
});

test('an npm shim that starts a native program runs that program directly, without Node', async (t) => {
  const { mkdtempSync, rmSync, writeFileSync, mkdirSync } = await import('node:fs');
  const dir = mkdtempSync(path.join(os.tmpdir(), 'agenv-native-shim-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  mkdirSync(path.join(dir, 'node_modules', 'opencode-ai', 'bin'), { recursive: true });
  // The shape opencode-ai 1.19.5 installs (reported by adapter_ecosystem).
  writeFileSync(path.join(dir, 'opencode.cmd'), '@ECHO off\r\nGOTO start\r\n:find_dp0\r\nSET dp0=%~dp0\r\nEXIT /b\r\n:start\r\nSETLOCAL\r\nCALL :find_dp0\r\n"%dp0%\\node_modules\\opencode-ai\\bin\\opencode.exe"   %*\r\n');
  const { launchCommand } = await import('../src/adapters.mjs');
  const l = await launchCommand(path.join(dir, 'opencode.cmd'), ['--version'], { isSea: true, env: { PATH: '' } });
  assert.deepEqual([l.executable, l.args, l.ambiguity], [path.join(dir, 'node_modules', 'opencode-ai', 'bin', 'opencode.exe'), ['--version'], undefined]);
});

// Safe while red: the registry is a stub that records writes, so a missing guard fails the test
// without touching this user's PATH.
test('a Windows run acting on another home never writes the user PATH', async (t) => {
  const { runSteps } = await import('../src/lifecycle.mjs');
  const home = mkdtempSync(path.join(os.tmpdir(), 'agenv-foreign-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const writes = [];
  const windowsPath = { readPath: () => ({ user: { value: '' } }), writePath: (...a) => writes.push(a), planPath: ({ current, entries }) => ({ changed: true, value: [...entries, current].join(';') }) };
  const dir = path.join(path.parse(os.homedir()).root, 'agenv-never-on-path', 'bin');
  await assert.rejects(runSteps([{ pathAdd: dir }], { env: process.env, platform: 'win32', home, windowsPath }), (e) => e.code === 'foreign-home');
  assert.deepEqual(writes, []);
});

// Both guards above once read the environment, which a sandbox moves with the home it fakes; the
// registry they protect stays this user's, so they read the identity that owns it.
test('a sandbox whose HOME and TEMP name a fake home in the real temp folder never writes the user PATH', { skip: process.platform !== 'win32' && 'the profile temp folder is a Windows notion' }, async (t) => {
  const { runSteps } = await import('../src/lifecycle.mjs');
  const home = sandboxHome(t);
  assert.equal(os.homedir(), home);
  const writes = [];
  const windowsPath = { readPath: () => ({ user: { value: '' } }), writePath: (...a) => writes.push(a), planPath: ({ current, entries }) => ({ changed: true, value: [...entries, current].join(';') }) };
  await assert.rejects(runSteps([{ pathAdd: path.join(home, '.local', 'bin') }], { env: process.env, platform: 'win32', home: os.homedir(), windowsPath }), (e) => e.code === 'temp-path');
  assert.deepEqual(writes, []);
});

test('a sandbox whose USERPROFILE names a fake home is a run on another home, outside the temp folder too', async (t) => {
  const { runSteps } = await import('../src/lifecycle.mjs');
  const home = sandboxHome(t);
  const writes = [];
  const windowsPath = { readPath: () => ({ user: { value: '' } }), writePath: (...a) => writes.push(a), planPath: ({ current, entries }) => ({ changed: true, value: [...entries, current].join(';') }) };
  const dir = path.join(path.parse(home).root, 'agenv-never-on-path', 'bin');
  await assert.rejects(runSteps([{ pathAdd: dir }], { env: process.env, platform: 'win32', home: os.homedir(), windowsPath }), (e) => e.code === 'foreign-home');
  assert.deepEqual(writes, []);
});

test('a missing tool agenv can only detect is planned as blocked with its reason, so the rest of the load still runs', async (t) => {
  const real = await builtinRegistry();
  const registry = createRegistry([real.get('gpg'), fakeAdapter()]);
  const w = world(t);
  const entries = await planTools({ registry, profile: { tools: [{ id: 'gpg', version: '2.0.0' }, { id: 'faketool', version: '1.0.0' }] }, inventory: null, ctx: { ...w.ctx, env: { ...w.ctx.env, PATH: w.bin } } });
  const gpg = entries.find((e) => e.id === 'gpg');
  assert.deepEqual([gpg.operation, gpg.preflight.blocked.status, gpg.preflight.blocked.code], ['install', 'unsupported', 'no-install-adapter']);
  assert.equal(entries.find((e) => e.id === 'faketool').preflight.status, 'planned');
});


// Found by adapter_ecosystem's review: a detection that threw read as "not installed", so an
// install was planned over a copy that may be there, and a manager that could not answer read as
// one that offers no such version.
test('a detection or offer that fails is a failure in the plan, never an absent tool or an unpinnable version', async (t) => {
  const { lifecycleAdapter, route, unsupported } = await import('../src/lifecycle.mjs');
  const SRC = 'https://example.invalid/x';
  const no = unsupported('fixture', SRC);
  const ops = (r) => ({ install: r, update: r, configure: no, repair: no, auth: no, service: no, uninstall: no });
  const broken = lifecycleAdapter({ id: 'broken', commands: ['broken'], sources: [SRC], detect: async () => { throw new Error('probe exited 1'); }, operations: ops(route({ os: ['windows', 'macos', 'linux'], source: SRC, plan: () => [] })) });
  const offline = lifecycleAdapter({ id: 'offline', commands: ['offline'], sources: [SRC], detect: async () => ({ id: 'offline', installed: false }), operations: ops(route({ os: ['windows', 'macos', 'linux'], source: SRC, manager: 'fakemgr', pin: 'prefix', available: async () => { throw new Error('ENOTFOUND registry.example'); }, plan: () => [] })) });
  const w = world(t);
  const entries = await planTools({ registry: createRegistry([broken, offline]), profile: { tools: [{ id: 'broken', version: '1.0.0' }, { id: 'offline', version: '1.0.0' }] }, inventory: null, ctx: w.ctx });
  const by = Object.fromEntries(entries.map((e) => [e.id, e.preflight?.blocked]));
  assert.deepEqual([by.broken?.status, by.broken?.code], ['failed', 'probe-failed']);
  assert.match(by.broken.reason, /probe exited 1/);
  assert.deepEqual([by.offline?.status, by.offline?.code], ['failed', 'offer-unreadable']);
  assert.match(by.offline.reason, /ENOTFOUND/);
});

test('an exact pin falls through to the next route that offers it, and blocks naming every route tried when none does', async (t) => {
  const { lifecycleAdapter, route, unsupported, preflight: pf } = await import('../src/lifecycle.mjs');
  const SRC = 'https://example.invalid/x';
  const mk = (offered) => lifecycleAdapter({ id: 'pinned', commands: ['pinned'], detect: async () => ({ installed: false }), sources: [SRC], operations: {
    install: [route({ os: ['windows', 'macos', 'linux'], name: 'manager', offers: async (c, v) => offered.manager.includes(v), source: SRC, plan: () => [{ run: ['manager-step'] }] }), route({ os: ['windows', 'macos', 'linux'], name: 'vendor archive', offers: async (c, v) => offered.archive.includes(v), source: SRC, plan: () => [{ run: ['archive-step'] }] })],
    update: unsupported('x', SRC), configure: unsupported('x', SRC), repair: unsupported('x', SRC), auth: unsupported('x', SRC), service: unsupported('x', SRC), uninstall: unsupported('x', SRC) } });
  const ctx = { env: {}, platform: process.platform, home: '/' };
  const viaArchive = await pf(mk({ manager: ['2.0.0'], archive: ['1.5.0'] }), 'install', ctx, { version: '1.5.0' }, { installed: false });
  assert.deepEqual([viaArchive.status, viaArchive.steps[0].run[0], viaArchive.tried], ['planned', 'archive-step', ['manager']]);
  const none = await pf(mk({ manager: ['2.0.0'], archive: ['2.0.0'] }), 'install', ctx, { version: '1.5.0' }, { installed: false });
  assert.deepEqual([none.blocked.status, none.blocked.code], ['unsupported', 'version-unavailable']);
  assert.match(none.blocked.reason, /1\.5\.0 is offered by none of the routes tried: manager, vendor archive/);
  const pinned = mk({ manager: [], archive: [] });
  const needy = fakeAdapter({ id: 'needy', requires: ['pinned'] });
  const w = world(t);
  const entries = await planTools({ registry: createRegistry([pinned, needy]), profile: { tools: [{ id: 'pinned', version: '1.5.0' }, { id: 'needy', version: '1.0.0' }] }, inventory: null, ctx: w.ctx });
  assert.deepEqual(entries.map((e) => [e.id, e.preflight.blocked?.code]), [['needy', 'blocked-behind'], ['pinned', 'version-unavailable']], 'the dependent is blocked behind, not failed');
});

test('a run on another home never falls back to this user\'s PATH to find a command', async (t) => {
  const { runSteps } = await import('../src/lifecycle.mjs');
  const w = world(t);
  // A name no machine has, so the parent's fallback asks the fresh launch and says so, and nothing real runs.
  await assert.rejects(runSteps([{ run: ['agenv-no-such-tool-7c1', '--version'] }], { ...w.ctx, env: { PATH: w.bin } }), (e) => e.code === 'command-missing' && !/fresh launch/.test(e.message));
});
