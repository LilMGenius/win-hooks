import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync, appendFileSync } from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { digest } from '../src/canonical.mjs';
import { execute } from '../src/executor.mjs';
import { download } from '../src/download.mjs';
import { acquire, lockPath } from '../src/locks.mjs';
import { run } from '../src/runtime.mjs';

function tmp(t, label) {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'agenv-exec-' + label + '-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// A fixture adapter whose resources are files: observe hashes them, apply writes them after a
// delay and logs when it ran.
function fileAdapter(dir, { delay = 200, log = [], fail = {}, idempotent = {}, gate } = {}) {
  const file = (key) => path.join(dir, key.split(':')[1]);
  return {
    log,
    idempotent,
    async observe(keys) {
      return Object.fromEntries(keys.map((k) => [k, existsSync(file(k)) ? createHash('sha256').update(readFileSync(file(k))).digest('hex') : null]));
    },
    async apply(action) {
      const entry = { id: action.inputs.name, start: Date.now() };
      log.push(entry);
      if (gate) await gate(action);
      await sleep(delay);
      if (fail[action.inputs.name]) { fail[action.inputs.name]--; throw Object.assign(new Error('flaky'), { transient: true, code: 'EFLAKY' }); }
      for (const k of action.resourceKeys) writeFileSync(file(k), action.inputs.name);
      entry.end = Date.now();
      return { status: 'changed', changedResources: action.resourceKeys, rollbackCapability: 'reversible' };
    },
  };
}

function entry(name, keys, { dependsOn = [], requires = 'none', state } = {}) {
  const expectedStateDigest = digest(state ?? Object.fromEntries(keys.map((k) => [k, null])));
  const actionId = digest({ name, keys });
  return { action: { schemaVersion: 1, actionId, adapterId: 'files', operation: 'configure', inputs: { name }, resourceKeys: keys, expectedStateDigest }, dependsOn, requires, permissions: requires === 'consent' ? ['network'] : [], support: 'unverified' };
}
const overlap = (a, b) => a.start < b.end && b.start < a.end;

// Measured 2026-11-06 on the clean Windows guest: a winget install of the Unity editor wrote no log
// line for 12 minutes, so the case's stall detector stopped a load that was still downloading.
test('an action that keeps running reports a running event with its elapsed time until it ends', { timeout: 15_000 }, async (t) => {
  const dir = tmp(t, 'heartbeat');
  const slow = { idempotent: {}, async observe(keys) { return Object.fromEntries(keys.map((k) => [k, null])); }, apply: () => sleep(450).then(() => ({ status: 'changed' })) };
  const e = entry('slow', ['pkg:slow']);
  const events = [];
  const r = await execute({ plan: { actions: [{ ...e, action: { ...e.action, adapterId: 'slow', operation: 'install' } }] }, adapters: { slow }, jobs: 1, lockRoot: path.join(dir, 'locks'), heartbeatMs: 100, onEvent: (x) => events.push(x) });
  assert.equal(r.results[0].status, 'changed');
  const types = events.map((x) => x.type);
  const beats = events.filter((x) => x.type === 'running');
  assert.ok(beats.length >= 3, 'a running event every heartbeat: ' + types.join(' '));
  assert.ok(types.indexOf('start') < types.indexOf('running') && types.lastIndexOf('running') < types.indexOf('end'), 'running events fall between start and end');
  assert.ok(beats.every((x) => x.actionId === e.action.actionId && x.adapterId === 'slow' && x.operation === 'install'), 'each names the action');
  assert.ok(beats.every((x, i) => x.elapsedMs >= 100 * (i + 1) - 20), 'each carries the time since start');
  await sleep(250);
  assert.equal(events.filter((x) => x.type === 'running').length, beats.length, 'no running event after the action ended');
});

test('an action whose apply never settles ends at its deadline and the run still finishes', { timeout: 15_000 }, async (t) => {
  const dir = tmp(t, 'deadline');
  const files = fileAdapter(dir, { delay: 10 });
  const stuck = { idempotent: {}, async observe(keys) { return Object.fromEntries(keys.map((k) => [k, null])); }, apply: () => new Promise(() => {}) };
  const hung = { ...entry('hung', ['pkg:hung']), action: { ...entry('hung', ['pkg:hung']).action, adapterId: 'stuck', operation: 'install' } };
  const events = [];
  const r = await execute({ plan: { actions: [hung, entry('after', ['file:after'])] }, adapters: { files, stuck }, jobs: 1, lockRoot: path.join(dir, 'locks'), actionTimeoutMs: 300, onEvent: (e) => events.push(e) });
  assert.deepEqual(r.results.map((x) => x.status), ['failed', 'changed']);
  assert.match(r.results[0].evidence[0].summary, /deadline: stuck install did not finish within/);
  assert.ok(events.some((e) => e.type === 'start' && e.adapterId === 'stuck' && e.operation === 'install'), 'events name the action that started');
});

// A winget install of the Unity editor runs past the default deadline while it downloads 3.85 GB.
test('an adapter that names a longer deadline for an action keeps it past the default', { timeout: 15_000 }, async (t) => {
  const dir = tmp(t, 'own-deadline');
  const long = { idempotent: {}, deadlineMs: (a) => (a.inputs.name === 'editor' ? 1_000 : undefined), async observe(keys) { return Object.fromEntries(keys.map((k) => [k, null])); }, apply: () => sleep(400).then(() => ({ status: 'changed' })) };
  const as = (name) => { const e = entry(name, ['pkg:' + name]); return { ...e, action: { ...e.action, adapterId: 'long', operation: 'install' } }; };
  const r = await execute({ plan: { actions: [as('editor'), as('tool')] }, adapters: { long }, jobs: 2, lockRoot: path.join(dir, 'locks'), actionTimeoutMs: 150 });
  assert.deepEqual(r.results.map((x) => x.status), ['changed', 'failed']);
  assert.match(r.results[1].evidence[0].summary, /did not finish within 0\.15 s/);
});

// Found by adapter_ecosystem's review: the deadline released the locks while the abandoned apply
// kept writing, so another process could take the same resource mid-write.
test('an action past its deadline keeps its resource locked until its apply really ends', { timeout: 15_000 }, async (t) => {
  const dir = tmp(t, 'linger');
  const lockRoot = path.join(dir, 'locks');
  let done = false;
  const slow = { idempotent: {}, async observe(keys) { return Object.fromEntries(keys.map((k) => [k, null])); }, apply: () => sleep(600).then(() => { done = true; return { status: 'changed' }; }) };
  const e = entry('slow', ['pkg:slow']);
  const r = await execute({ plan: { actions: [{ ...e, action: { ...e.action, adapterId: 'slow', operation: 'install' } }] }, adapters: { slow }, jobs: 1, lockRoot, actionTimeoutMs: 100 });
  assert.equal(r.results[0].status, 'failed');
  assert.equal(done, false, 'the apply is still running');
  await assert.rejects(acquire(['pkg:slow'], { lockRoot, retries: 0 }), 'another writer cannot take the resource while the abandoned apply runs');
  await sleep(900);
  assert.equal(done, true);
  const release = await acquire(['pkg:slow'], { lockRoot, retries: 0 });
  await release();
});

// Settings files are written after the software of the same load, whether that install worked or
// not: runsAfter orders without making the later action depend on the earlier one's success.
test('runsAfter waits for the earlier action to end and still runs when it failed', { timeout: 15_000 }, async (t) => {
  const dir = tmp(t, 'soft');
  const log = [];
  const files = fileAdapter(dir, { delay: 10, log });
  const broken = { idempotent: {}, async observe(keys) { return Object.fromEntries(keys.map((k) => [k, null])); }, async apply() { await sleep(150); log.push({ id: 'tool', end: Date.now() }); throw new Error('install failed'); } };
  const tool = entry('tool', ['pkg:tool']);
  const toolEntry = { ...tool, action: { ...tool.action, adapterId: 'broken', operation: 'install' } };
  const settings = { ...entry('settings', ['file:settings']), runsAfter: [toolEntry.action.actionId] };
  const r = await execute({ plan: { actions: [settings, toolEntry] }, adapters: { files, broken }, jobs: 4, lockRoot: path.join(dir, 'locks') });
  assert.deepEqual(r.results.map((x) => x.status), ['changed', 'failed']);
  const by = Object.fromEntries(log.map((x) => [x.id, x]));
  assert.ok(by.settings.start >= by.tool.end, 'the settings write started after the install ended');
});

test('an action waiting on a dependency no action provides fails instead of waiting forever', { timeout: 15_000 }, async (t) => {
  const dir = tmp(t, 'orphan');
  const r = await execute({ plan: { actions: [entry('a', ['file:a']), entry('b', ['file:b'], { dependsOn: ['0'.repeat(64)] })] }, adapters: { files: fileAdapter(dir, { delay: 10 }) }, jobs: 1, lockRoot: path.join(dir, 'locks') });
  assert.deepEqual(r.results.map((x) => x.status), ['changed', 'failed']);
  assert.match(r.results[1].evidence[0].summary, /never started: it depends on 0{12}/);
});

test('independent actions overlap and actions sharing a resource never do', async (t) => {
  const dir = tmp(t, 'overlap');
  const adapter = fileAdapter(dir);
  const plan = { actions: [entry('a', ['file:a']), entry('b', ['file:b']), entry('c', ['file:a', 'file:c'])] };
  const r = await execute({ plan, adapters: { files: adapter }, jobs: 4, lockRoot: path.join(dir, 'locks') });
  assert.deepEqual(r.results.map((x) => x.status), ['changed', 'changed', 'conflict']);
  const by = Object.fromEntries(adapter.log.map((x) => [x.id, x]));
  assert.ok(overlap(by.a, by.b), 'independent actions ran one after another');
  const dir2 = tmp(t, 'serial');
  const serial = fileAdapter(dir2);
  const plan2 = { actions: [entry('a', ['file:a']), entry('b', ['file:a', 'file:b'], { state: { 'file:a': createHash('sha256').update('a').digest('hex'), 'file:b': null } })] };
  const r2 = await execute({ plan: plan2, adapters: { files: serial }, jobs: 4, lockRoot: path.join(dir2, 'locks') });
  assert.deepEqual(r2.results.map((x) => x.status), ['changed', 'changed']);
  assert.equal(overlap(serial.log[0], serial.log[1]), false);
});

test('a state change after planning is a conflict and nothing is written', async (t) => {
  const dir = tmp(t, 'drift');
  writeFileSync(path.join(dir, 'x'), 'edited by a person');
  const adapter = fileAdapter(dir);
  const r = await execute({ plan: { actions: [entry('x', ['file:x'])] }, adapters: { files: adapter }, lockRoot: path.join(dir, 'locks') });
  assert.equal(r.results[0].status, 'conflict');
  assert.equal(r.exitCode, 4);
  assert.equal(adapter.log.length, 0);
  assert.equal(readFileSync(path.join(dir, 'x'), 'utf8'), 'edited by a person');
});

test('a failure fails its dependents, independent work completes and the run fails', async (t) => {
  const dir = tmp(t, 'deps');
  const adapter = fileAdapter(dir, { fail: { a: 1 } });
  const a = entry('a', ['file:a']);
  const plan = { actions: [a, entry('b', ['file:b'], { dependsOn: [a.action.actionId] }), entry('c', ['file:c'])] };
  const r = await execute({ plan, adapters: { files: adapter }, jobs: 2, lockRoot: path.join(dir, 'locks') });
  assert.deepEqual(r.results.map((x) => x.status), ['failed', 'failed', 'changed']);
  assert.match(r.results[1].evidence[0].summary, /dependency/);
  assert.equal(r.exitCode, 5);
});

test('a mutation is retried only when its adapter declares it idempotent', async (t) => {
  const once = fileAdapter(tmp(t, 'once'), { fail: { a: 1 }, delay: 10 });
  const r1 = await execute({ plan: { actions: [entry('a', ['file:a'])] }, adapters: { files: once }, lockRoot: tmp(t, 'l1') });
  assert.deepEqual([r1.results[0].status, once.log.length], ['failed', 1]);
  const again = fileAdapter(tmp(t, 'again'), { fail: { a: 2 }, delay: 10, idempotent: { configure: true } });
  const r2 = await execute({ plan: { actions: [entry('a', ['file:a'])] }, adapters: { files: again }, lockRoot: tmp(t, 'l2') });
  assert.deepEqual([r2.results[0].status, again.log.length], ['changed', 3]);
});

test('consent and unsupported actions report their status without running', async (t) => {
  const adapter = fileAdapter(tmp(t, 'consent'));
  const r = await execute({ plan: { actions: [entry('a', ['file:a'], { requires: 'consent' }), entry('b', ['file:b'], { requires: 'unsupported' })] }, adapters: { files: adapter }, lockRoot: tmp(t, 'l') });
  assert.deepEqual(r.results.map((x) => x.status), ['needs-consent', 'unsupported']);
  assert.equal(adapter.log.length, 0);
});

test('cancellation stops new work and lets the running action finish', async (t) => {
  const dir = tmp(t, 'cancel');
  const controller = new AbortController();
  const adapter = fileAdapter(dir, { delay: 300, gate: async () => controller.abort() });
  const plan = { actions: [entry('a', ['file:a']), entry('b', ['file:b']), entry('c', ['file:c'])] };
  const r = await execute({ plan, adapters: { files: adapter }, jobs: 1, lockRoot: path.join(dir, 'locks'), signal: controller.signal });
  assert.deepEqual(r.results.map((x) => x.status), ['changed', 'cancelled', 'cancelled']);
  assert.equal(adapter.log.length, 1);
  assert.equal(r.exitCode, 130);
});

test('a lost lock stops every later write', async (t) => {
  const dir = tmp(t, 'lost');
  const lockRoot = path.join(dir, 'locks');
  const events = [];
  const adapter = fileAdapter(dir, {
    delay: 10,
    gate: async (action) => {
      if (action.inputs.name !== 'a') return;
      rmSync(lockPath(lockRoot, 'file:a'), { recursive: true, force: true });
      for (let i = 0; i < 80 && !events.some((e) => e.type === 'lock-lost'); i++) await sleep(100);
    },
  });
  const plan = { actions: [entry('a', ['file:a']), entry('b', ['file:b'])] };
  const r = await execute({ plan, adapters: { files: adapter }, jobs: 1, lockRoot, onEvent: (e) => events.push(e) });
  assert.ok(events.some((e) => e.type === 'lock-lost'));
  assert.equal(r.results[1].status, 'cancelled');
  assert.equal(existsSync(path.join(dir, 'b')), false);
  assert.match(r.stopped, /lock lost/);
});

test('two processes holding one resource never write at the same time', async (t) => {
  const dir = tmp(t, 'procs');
  const timeline = path.join(dir, 'timeline.log');
  const mod = new URL('../src/locks.mjs', import.meta.url).href;
  const script = 'const { acquire } = await import(' + JSON.stringify(mod) + '); const fs = await import("node:fs"); for (let i = 0; i < 3; i++) { const release = await acquire(["file:shared"], { lockRoot: ' + JSON.stringify(path.join(dir, 'locks')) + ' }); fs.appendFileSync(' + JSON.stringify(timeline) + ', process.pid + " start " + Date.now() + "\\n"); await new Promise((r) => setTimeout(r, 150)); fs.appendFileSync(' + JSON.stringify(timeline) + ', process.pid + " end " + Date.now() + "\\n"); await release(); }';
  const [p1, p2] = await Promise.all([1, 2].map(() => run({ executable: process.execPath, args: ['--input-type=module', '-e', script], timeoutMs: 60_000 })));
  assert.deepEqual([p1.exit, p2.exit], [0, 0]);
  const lines = readFileSync(timeline, 'utf8').trim().split('\n').map((l) => l.split(' '));
  assert.equal(lines.length, 12);
  for (let i = 0; i < lines.length; i += 2) {
    assert.equal(lines[i][1], 'start');
    assert.equal(lines[i + 1][1], 'end');
    assert.equal(lines[i][0], lines[i + 1][0], 'another process wrote inside a held lock');
  }
});

async function server(t, handler) {
  const s = http.createServer(handler);
  await new Promise((r) => s.listen(0, '127.0.0.1', r));
  t.after(() => s.close());
  return 'http://127.0.0.1:' + s.address().port;
}

test('a download is returned only when its sha256 matches', async (t) => {
  const body = Buffer.from('payload bytes '.repeat(1000));
  const good = createHash('sha256').update(body).digest('hex');
  const base = await server(t, (req, res) => { res.writeHead(200, { 'content-length': body.length }); res.end(body); });
  const cache = tmp(t, 'cache');
  const ok = await download({ url: base + '/a', sha256: good, cacheDir: cache });
  assert.equal(readFileSync(ok.path).equals(body), true);
  await assert.rejects(download({ url: base + '/a', sha256: 'f'.repeat(64), cacheDir: cache }), (e) => e.code === 'digest-mismatch');
  assert.deepEqual(readdirSync(cache), [good]);
  writeFileSync(ok.path, 'tampered');
  const again = await download({ url: base + '/a', sha256: good, cacheDir: cache });
  assert.equal(again.cached, false);
  assert.equal(readFileSync(again.path).equals(body), true);
  await assert.rejects(download({ url: base + '/a', cacheDir: cache }), (e) => e.code === 'missing-digest');
});

test('an interrupted download retries at most twice and leaves no partial file', async (t) => {
  const body = Buffer.alloc(200_000, 7);
  const good = createHash('sha256').update(body).digest('hex');
  let calls = 0;
  let healAfter = 2;
  const base = await server(t, (req, res) => {
    calls++;
    res.writeHead(200, { 'content-length': body.length });
    if (calls > healAfter) return res.end(body);
    res.write(body.subarray(0, 1000));
    setTimeout(() => res.destroy(), 20);
  });
  const cache = tmp(t, 'partial');
  const healed = await download({ url: base + '/x', sha256: good, cacheDir: cache });
  assert.deepEqual([healed.attempts, calls], [3, 3]);
  calls = 0;
  healAfter = 99;
  const cache2 = tmp(t, 'broken');
  await assert.rejects(download({ url: base + '/x', sha256: good, cacheDir: cache2 }), (e) => ['interrupted', 'truncated'].includes(e.code));
  assert.equal(calls, 3);
  assert.deepEqual(readdirSync(cache2), []);
});

// Measured 2026-11-04 on the clean Windows guest: the 338 MB Claude Code binary arrived at about
// 2 MB/s and was aborted after 250 MB, since the timeout bounded the whole transfer. A download
// that keeps sending is never cut off; one that stops sending for the timeout is.
test('a slow download that keeps sending completes, and one that stops sending is aborted', { timeout: 20_000 }, async (t) => {
  const body = Buffer.alloc(40_000, 3);
  const good = createHash('sha256').update(body).digest('hex');
  let stall = false;
  const base = await server(t, (req, res) => {
    res.writeHead(200, { 'content-length': body.length });
    let i = 0;
    const tick = setInterval(() => {
      if (stall && i >= 8) return;
      res.write(body.subarray(i * 2000, (i + 1) * 2000));
      if (++i === 20) { clearInterval(tick); res.end(); }
    }, 100);
    res.on('close', () => clearInterval(tick));
  });
  const slow = await download({ url: base + '/slow', sha256: good, cacheDir: tmp(t, 'slow'), timeoutMs: 600 });
  assert.equal(slow.sha256, good, 'two seconds of steady bytes outlast a 600 ms timeout');
  stall = true;
  const begun = Date.now();
  await assert.rejects(download({ url: base + '/stall', sha256: good, cacheDir: tmp(t, 'stall'), timeoutMs: 600, attempts: 1 }), (e) => e.code === 'interrupted');
  assert.ok(Date.now() - begun < 5000);
});

test('a gzip-encoded download is checked by its digest, not by the encoded content-length', async (t) => {
  const { gzipSync } = await import('node:zlib');
  const body = Buffer.from('#!/bin/sh\necho ' + 'x'.repeat(4000) + '\n');
  const sha = createHash('sha256').update(body).digest('hex');
  const packed = gzipSync(body);
  // fetch hands back the decoded body while content-length still counts the encoded bytes.
  const fetchImpl = async () => new Response(body, { status: 200, headers: { 'content-encoding': 'gzip', 'content-length': String(packed.length) } });
  const cache = mkdtempSync(path.join(os.tmpdir(), 'agenv-gz-'));
  t.after(() => rmSync(cache, { recursive: true, force: true }));
  const got = await download({ url: 'https://example.invalid/install.sh', sha256: sha, cacheDir: cache, fetchImpl });
  assert.equal(readFileSync(got.path).equals(body), true);
  const plain = async () => new Response(body.subarray(0, 100), { status: 200, headers: { 'content-length': String(body.length) } });
  await assert.rejects(download({ url: 'https://example.invalid/short', sha256: sha, cacheDir: path.join(cache, 'fresh'), fetchImpl: plain, attempts: 1 }), (e) => e.code === 'truncated', 'an unencoded short body is still truncated');
});

