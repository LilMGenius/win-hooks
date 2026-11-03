import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { chmodSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import nodeFs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { architectureOf, classifyManager, createRegistry, defineAdapter, commandAdapter, whichAll } from '../src/adapters.mjs';
import { builtinRegistry, inspect, loadSupport, supportCell, SUPPORT_STATUSES, OPERATIONS } from '../src/inventory.mjs';
import { collectRecords, readPolicy, windowBoundary, writePolicy, DAY_MS } from '../src/collect.mjs';
import { orphanedInstallers, signingCapability } from '../src/diagnostics.mjs';
import { run } from '../src/runtime.mjs';

const win = process.platform === 'win32';

function tmp(t, label) {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'agenv-inv-' + label + '-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

// A command that prints a version: an npm-style shim on Windows, a script with an absolute
// shebang elsewhere, so PATH can hold nothing but the fixture directories.
function makeTool(dir, name, version, { brokenTarget = false } = {}) {
  mkdirSync(path.join(dir, 'node_modules', name), { recursive: true });
  const js = path.join(dir, 'node_modules', name, 'cli.js');
  if (!brokenTarget) writeFileSync(js, 'console.log(' + JSON.stringify(name + ' version ' + version) + ')\n');
  if (win) {
    writeFileSync(path.join(dir, name + '.cmd'), '@ECHO off\r\n"%_prog%"  "%dp0%\\node_modules\\' + name + '\\cli.js" %*\r\n');
    return path.join(dir, name + '.cmd');
  }
  const file = path.join(dir, name);
  writeFileSync(file, '#!' + process.execPath + '\nconsole.log(' + JSON.stringify(name + ' version ' + version) + ')\n');
  chmodSync(file, 0o755);
  return file;
}

function treeDigest(root) {
  const h = createHash('sha256');
  const walk = (d) => {
    for (const e of readdirSync(d, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      const f = path.join(d, e.name);
      const st = statSync(f);
      h.update(f + ':' + st.size + ':' + st.mtimeMs + ':' + st.mode);
      if (e.isDirectory()) walk(f); else h.update(readFileSync(f));
    }
  };
  walk(root);
  return h.digest('hex');
}

const envWith = (dirs) => ({ PATH: dirs.join(win ? ';' : ':'), PATHEXT: '.COM;.EXE;.BAT;.CMD', SystemRoot: process.env.SystemRoot });

test('inventory is read-only and keeps installed, executable, reachable and authenticated apart', async (t) => {
  const home = tmp(t, 'home');
  const bin = path.join(home, 'bin');
  mkdirSync(bin);
  makeTool(bin, 'faketool', '4.5.6');
  const before = treeDigest(home);
  const registry = createRegistry([commandAdapter({ id: 'faketool', commands: ['faketool'] })]);
  const r = await inspect({ registry, select: ['faketool'], ctx: { env: envWith([bin]), platform: process.platform, home } });
  assert.equal(treeDigest(home), before);
  const tool = r.tools[0];
  assert.equal(tool.installed, true);
  assert.equal(tool.executable, true);
  assert.equal(tool.reachable, null);
  assert.equal(tool.authenticated, null);
  assert.equal(tool.route.version, '4.5.6');
  assert.equal(tool.route.ownership, 'user');
  assert.equal(r.status, 'satisfied');
});

test('collisions, unknown managers and unrunnable files are reported, never guessed', async (t) => {
  const root = tmp(t, 'routes');
  const a = path.join(root, 'a');
  const b = path.join(root, 'b');
  const c = path.join(root, 'c');
  for (const d of [a, b, c]) mkdirSync(d);
  makeTool(a, 'dup', '1.0.0');
  makeTool(b, 'dup', '2.0.0');
  const broken = makeTool(c, 'broken', '1.0.0', { brokenTarget: true });
  if (!win) chmodSync(broken, 0o000);
  const registry = createRegistry([commandAdapter({ id: 'dup', commands: ['dup'] }), commandAdapter({ id: 'broken', commands: ['broken'] }), commandAdapter({ id: 'absent', commands: ['absent-tool'] })]);
  const r = await inspect({ registry, select: ['dup', 'broken', 'absent'], ctx: { env: envWith([a, b, c]), platform: process.platform, home: root } });
  const by = Object.fromEntries(r.tools.map((x) => [x.id, x]));
  assert.deepEqual(by.dup.ambiguities.map((x) => x.kind).sort(), ['collision', 'unknown-manager']);
  assert.equal(by.dup.route.version, '1.0.0');
  assert.equal(by.dup.candidates.length, 2);
  assert.equal(by.broken.executable, false);
  assert.ok(by.broken.ambiguities.some((x) => ['inaccessible', 'not-executable'].includes(x.kind)));
  assert.deepEqual([by.absent.installed, by.absent.executable, by.absent.route], [false, false, null]);
});

test('an adapter that reads records runs only when selected by id', async () => {
  let reads = 0;
  const browser = defineAdapter({ id: 'browser', capabilities: ['browser-history'], detect: async () => { reads++; return { id: 'browser', installed: true }; } });
  const plain = defineAdapter({ id: 'plain', detect: async () => ({ id: 'plain', installed: true }) });
  const registry = createRegistry([browser, plain]);
  const broad = await inspect({ registry, gaps: true, ctx: {} });
  assert.equal(reads, 0);
  assert.deepEqual(broad.skipped.map((s) => s.id), ['browser']);
  assert.deepEqual(broad.tools.map((x) => x.id), ['plain']);
  await inspect({ registry, select: ['browser'], ctx: {} });
  assert.equal(reads, 1);
});

test('a failing adapter is named while the others complete, and the inventory fails', async () => {
  const denied = defineAdapter({ id: 'denied', detect: async () => { throw Object.assign(new Error('EACCES: permission denied'), { code: 'EACCES' }); } });
  const fine = defineAdapter({ id: 'fine', detect: async () => ({ id: 'fine', installed: true, executable: true }) });
  const r = await inspect({ registry: createRegistry([denied, fine]), select: ['denied', 'fine', 'nope'], ctx: {} });
  assert.equal(r.status, 'failed');
  assert.equal(r.exitCode, 5);
  assert.deepEqual(r.failures.map((f) => [f.id, f.code]), [['denied', 'EACCES'], ['nope', 'unknown-adapter']]);
  assert.equal(r.tools.find((x) => x.id === 'fine').executable, true);
  assert.equal(r.tools.find((x) => x.id === 'denied').error.code, 'EACCES');
});

test('file headers name the architecture and real paths name the manager', () => {
  const pe = Buffer.alloc(0x100); pe.write('MZ'); pe.writeUInt32LE(0x80, 0x3c); pe.writeUInt32LE(0x4550, 0x80); pe.writeUInt16LE(0xaa64, 0x84);
  assert.equal(architectureOf(pe), 'arm64');
  const elf = Buffer.alloc(64); elf.writeUInt32BE(0x7f454c46, 0); elf[5] = 1; elf.writeUInt16LE(0x3e, 18);
  assert.equal(architectureOf(elf), 'x64');
  assert.equal(architectureOf(Buffer.from('#!/bin/sh\n')), 'script');
  assert.equal(classifyManager('D:\\Profiles\\x\\AppData\\Roaming\\npm\\node_modules\\a\\b.js'), 'npm');
  assert.equal(classifyManager('/opt/homebrew/bin/git'), 'homebrew');
  assert.equal(classifyManager('/tmp/somewhere/tool'), null);
});

test('every support cell resolves to a declared status and only clean-guest evidence verifies', () => {
  const support = loadSupport();
  for (const id of builtinRegistry().ids()) for (const os of support.os) for (const arch of support.arch) for (const operation of support.operations) {
    const cell = supportCell(support, { adapter: id, os, arch, operation });
    assert.ok(SUPPORT_STATUSES.includes(cell.status), id + os + arch + operation);
    if (cell.status === 'verified') assert.match(String(cell.evidence), /tier G|guest/i);
    if (operation !== 'detect') assert.notEqual(cell.status, 'verified');
  }
  assert.deepEqual(support.operations, OPERATIONS);
  assert.equal(supportCell(support, { adapter: 'git', os: 'linux', arch: 'arm64', operation: 'install' }).status, 'unverified');
});

// An io wrapper that counts every filesystem call by kind, so a test can prove none happened.
function countingIo(fail = () => null) {
  const calls = [];
  const wrap = (name) => async (...args) => { calls.push([name, String(args[0])]); const e = fail(name, String(args[0])); if (e) throw e; return nodeFs[name](...args); };
  return { calls, io: { readdir: wrap('readdir'), stat: wrap('stat'), readFile: wrap('readFile'), realpath: wrap('realpath'), mkdir: wrap('mkdir'), writeFile: wrap('writeFile') } };
}

function session(dir, name, id, ageDays, now, { padding = 0 } = {}) {
  mkdirSync(dir, { recursive: true });
  const file = path.join(dir, name);
  const lines = [];
  if (padding) lines.push(JSON.stringify({ type: 'noise', text: 'x'.repeat(padding) }));
  lines.push(JSON.stringify({ type: 'session_meta', payload: { id } }));
  writeFileSync(file, lines.join('\n') + '\n');
  const when = new Date(now - ageDays * DAY_MS);
  utimesSync(file, when, when);
  return file;
}

test('the window boundary is whole UTC days, equal on every machine the same date', () => {
  const morningSeoul = Date.parse('2026-11-03T00:30:00+09:00');
  const eveningUtc = Date.parse('2026-11-02T23:10:00Z');
  assert.equal(windowBoundary({ maxAgeDays: 30, now: morningSeoul }), windowBoundary({ maxAgeDays: 30, now: eveningUtc }));
  assert.equal(windowBoundary({ maxAgeDays: 1, now: Date.parse('2026-11-03T12:00:00Z') }), Date.parse('2026-11-02T00:00:00Z'));
});

test('only records inside the window are read, and older ones are never opened', async (t) => {
  const root = tmp(t, 'records');
  const now = Date.now();
  const inside = session(root, 'new.jsonl', 'inside-1', 2, now);
  const outside = session(root, 'old.jsonl', 'outside-1', 40, now);
  const { calls, io } = countingIo();
  const r = await collectRecords({ sources: [{ id: 'codex', roots: [root] }], window: { maxAgeDays: 30 }, now, policy: { collection: 'enabled' }, io, env: {} });
  assert.deepEqual(r.records.map((x) => x.identity), ['inside-1']);
  const real = await nodeFs.realpath(root);
  assert.ok(calls.some(([n, f]) => n === 'readFile' && f === path.join(real, path.basename(inside))));
  assert.ok(!calls.some(([n, f]) => n === 'readFile' && path.basename(f) === path.basename(outside)));
});

test('a second collection parses nothing unchanged, and a changed input invalidates', async (t) => {
  const root = tmp(t, 'cache');
  const now = Date.now();
  session(root, 'a.jsonl', 'a', 1, now);
  session(root, 'b.jsonl', 'b', 1, now);
  const args = { sources: [{ id: 'codex', roots: [root] }], window: { maxAgeDays: 30 }, now, policy: { collection: 'enabled' }, env: {} };
  const first = await collectRecords(args);
  assert.equal(first.parsed, 2);
  const second = await collectRecords({ ...args, cache: first.cache });
  assert.deepEqual([second.parsed, second.cacheHits], [0, 2]);
  assert.deepEqual(second.records, first.records);
  const widened = await collectRecords({ ...args, window: { maxAgeDays: 31 }, cache: second.cache });
  assert.equal(widened.parsed, 2);
});

test('identity found past the first 8 KiB is read correctly', async (t) => {
  const root = tmp(t, 'meta');
  const now = Date.now();
  session(root, 'late.jsonl', 'late-meta', 1, now, { padding: 20_000 });
  const r = await collectRecords({ sources: [{ id: 'codex', roots: [root] }], window: { maxAgeDays: 30 }, now, policy: { collection: 'enabled' }, env: {} });
  assert.deepEqual(r.records.map((x) => x.identity), ['late-meta']);
});

test('a disabled policy makes zero file reads and zero requests, also in a new process', async (t) => {
  const root = tmp(t, 'disabled');
  const state = tmp(t, 'state');
  session(root, 'a.jsonl', 'a', 1, Date.now());
  await writePolicy(state, { collection: 'disabled' });
  const realFetch = globalThis.fetch;
  let fetched = 0;
  globalThis.fetch = () => { fetched++; throw new Error('network'); };
  try {
    const { calls, io } = countingIo();
    const r = await collectRecords({ sources: [{ id: 'codex', roots: [root] }], window: { maxAgeDays: 30 }, now: Date.now(), policy: await readPolicy(state), io, env: {} });
    assert.equal(r.status, 'disabled');
    assert.deepEqual(calls, []);
  } finally {
    globalThis.fetch = realFetch;
  }
  assert.equal(fetched, 0);
  const mod = new URL('../src/collect.mjs', import.meta.url).href;
  const child = await run({ executable: process.execPath, args: ['--input-type=module', '-e', 'const c = await import(' + JSON.stringify(mod) + '); const opened = []; const io = new Proxy({}, { get: (_, k) => async (...a) => { opened.push(k); throw new Error("no io") } }); const r = await c.collectRecords({ sources: [{ id: "codex", roots: [' + JSON.stringify(root) + '] }], window: { maxAgeDays: 30 }, now: Date.now(), policy: await c.readPolicy(' + JSON.stringify(state) + '), io, env: {} }); console.log(JSON.stringify({ status: r.status, opened }))'], parse: 'json' });
  assert.deepEqual(child.parsed, { status: 'disabled', opened: [] });
});

test('explicit and environment roots are both read and one session in two roots appears once', async (t) => {
  const now = Date.now();
  const explicit = tmp(t, 'explicit');
  const envHome = tmp(t, 'envhome');
  session(explicit, 'x.jsonl', 'shared', 1, now);
  session(explicit, 'y.jsonl', 'only-explicit', 1, now);
  session(path.join(envHome, 'sessions'), 'x-copy.jsonl', 'shared', 1, now);
  session(path.join(envHome, 'sessions'), 'z.jsonl', 'only-env', 1, now);
  const r = await collectRecords({ sources: [{ id: 'codex', roots: [explicit, explicit + path.sep], envVar: 'CODEX_HOME', envSubdir: 'sessions' }], window: { maxAgeDays: 30 }, now, policy: { collection: 'enabled' }, env: { CODEX_HOME: envHome } });
  assert.deepEqual(r.records.map((x) => x.identity).sort(), ['only-env', 'only-explicit', 'shared']);
});

test('a denied source is a named failure while the other sources complete', async (t) => {
  const now = Date.now();
  const open = tmp(t, 'open');
  const closed = tmp(t, 'closed');
  session(open, 'a.jsonl', 'a', 1, now);
  session(closed, 'b.jsonl', 'b', 1, now);
  const realClosed = await nodeFs.realpath(closed);
  const { io } = countingIo((name, p) => (name === 'readdir' && p === realClosed ? Object.assign(new Error('EPERM: operation not permitted'), { code: 'EPERM' }) : null));
  const r = await collectRecords({ sources: [{ id: 'denied', roots: [closed] }, { id: 'open', roots: [open] }], window: { maxAgeDays: 30 }, now, policy: { collection: 'enabled' }, io, env: {} });
  assert.equal(r.status, 'failed');
  assert.deepEqual(r.failures.map((f) => [f.source, f.code]), [['denied', 'EPERM']]);
  assert.deepEqual(r.records.map((x) => x.identity), ['a']);
});

test('an installer whose launcher died is reported with its process identity', () => {
  const table = [
    { pid: 4, parentPid: 0, name: 'System' },
    { pid: 700, parentPid: 4, name: 'services.exe' },
    { pid: 900, parentPid: 700, name: 'msiexec.exe', commandLine: 'C:\\Windows\\system32\\msiexec.exe /V' },
    { pid: 1200, parentPid: 1100, name: 'UpdaterSetup.exe', path: 'C:\\Windows\\Temp\\UpdaterSetup.exe' },
    { pid: 1300, parentPid: 700, name: 'setup.exe' },
  ];
  assert.deepEqual(orphanedInstallers(table), [{ pid: 1200, name: 'UpdaterSetup.exe', parentPid: 1100, path: 'C:\\Windows\\Temp\\UpdaterSetup.exe' }]);
});

test('signing that is required but cannot sign now is reported before any commit', async (t) => {
  const [git] = await whichAll('git');
  const repo = tmp(t, 'sign');
  const config = path.join(repo, 'gitconfig');
  writeFileSync(config, '');
  const env = { ...process.env, GIT_CONFIG_GLOBAL: config, GIT_CONFIG_NOSYSTEM: '1' };
  await run({ executable: git, args: ['init', '-q', repo], env });
  assert.deepEqual(await signingCapability({ git, gpg: null, env, cwd: repo }), { status: 'not-required' });
  await run({ executable: git, args: ['config', 'commit.gpgsign', 'true'], env, cwd: repo });
  assert.equal((await signingCapability({ git, gpg: null, env, cwd: repo })).status, 'unavailable');
  await run({ executable: git, args: ['config', 'user.signingkey', 'ABCDEF0123456789'], env, cwd: repo });
  const failing = await signingCapability({ git, gpg: process.execPath, env, cwd: repo });
  assert.equal(failing.status, 'unavailable');
  assert.equal(failing.key, 'ABCDEF0123456789');
});
