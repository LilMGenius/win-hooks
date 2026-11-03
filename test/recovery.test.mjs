import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { openJournal } from '../src/journal.mjs';
import { fileDigest, ownedWrite, recordIntent, resume, rollback, writeAtomic } from '../src/rollback.mjs';
import { addRecords, complete, listPending, withdraw } from '../src/pending.mjs';
import { migrateStateRoot } from '../src/migrate.mjs';
import { readPolicy, writePolicy } from '../src/collect.mjs';
import { run } from '../src/runtime.mjs';

function tmp(t, label) {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'agenv-rec-' + label + '-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function setup(t) {
  const home = tmp(t, 'home');
  const stateRoot = path.join(home, 'state');
  const journal = openJournal({ stateRoot, home });
  return { home, stateRoot, journal, file: path.join(home, '.tool', 'config.json') };
}

test('rollback restores the original, or removes a file agenv created', (t) => {
  const { stateRoot, journal, file, home } = setup(t);
  writeAtomic(file, 'original');
  ownedWrite({ journal, stateRoot, runId: 'run-1', actionId: 'a1', resourceKey: 'config:tool', file, bytes: 'desired' });
  const created = path.join(home, 'new.txt');
  ownedWrite({ journal, stateRoot, runId: 'run-1', actionId: 'a2', resourceKey: 'file:new', file: created, bytes: 'fresh' });
  assert.equal(readFileSync(file, 'utf8'), 'desired');
  const out = rollback({ journal, runId: 'run-1' });
  assert.deepEqual(out.map((x) => x.status), ['changed', 'changed']);
  assert.equal(readFileSync(file, 'utf8'), 'original');
  assert.equal(existsSync(created), false);
  assert.deepEqual(rollback({ journal, runId: 'run-1' }).map((x) => x.status), ['satisfied', 'satisfied']);
});

test('resume after a crash between write and receipt checks the postcondition and writes nothing', (t) => {
  const { stateRoot, journal, file } = setup(t);
  writeAtomic(file, 'original');
  recordIntent({ journal, stateRoot, runId: 'run-2', actionId: 'a1', resourceKey: 'config:tool', file, bytes: 'desired' });
  writeAtomic(file, 'desired');
  const before = statSync(file).mtimeMs;
  const out = resume({ journal, runId: 'run-2' });
  assert.deepEqual(out.map((x) => x.status), ['satisfied']);
  assert.equal(statSync(file).mtimeMs, before);
  assert.ok(journal.operations().some((e) => e.type === 'receipt' && e.resumed));
  const fresh = path.join(path.dirname(file), 'other.json');
  writeAtomic(fresh, 'untouched');
  recordIntent({ journal, stateRoot, runId: 'run-3', actionId: 'a2', resourceKey: 'config:other', file: fresh, bytes: 'desired' });
  assert.deepEqual(resume({ journal, runId: 'run-3' }).map((x) => x.status), ['write']);
});

test('a file a person changed after the write is a conflict, and both copies survive', (t) => {
  const { stateRoot, journal, file } = setup(t);
  writeAtomic(file, 'original');
  const { intent } = ownedWrite({ journal, stateRoot, runId: 'run-4', actionId: 'a1', resourceKey: 'config:tool', file, bytes: 'desired' });
  writeFileSync(file, 'edited by hand');
  const out = rollback({ journal, runId: 'run-4' });
  assert.equal(out[0].status, 'conflict');
  assert.equal(readFileSync(file, 'utf8'), 'edited by hand');
  assert.equal(readFileSync(intent.copy, 'utf8'), 'original');
  recordIntent({ journal, stateRoot, runId: 'run-5', actionId: 'a1', resourceKey: 'config:tool', file, bytes: 'next' });
  writeFileSync(file, 'edited again');
  assert.deepEqual(resume({ journal, runId: 'run-5' }).map((x) => x.status), ['conflict']);
});

test('no journal line carries a credential, a canary or the home path', (t) => {
  const { journal, home } = setup(t);
  const canary = 'AGENV_CANARY_' + 'Q1W2E3R4';
  journal.operation({ type: 'note', apiKey: 'plain-value', detail: 'token ' + canary + ' at ' + path.join(home, 'x'), header: 'Bearer ' + 'abcdefghijklmnopqrstuvwxyz012345' });
  journal.diagnostic({ type: 'failure', source: 'codex', message: 'EPERM reading ' + path.join(home, 'sessions') + ' with ' + canary });
  const text = readdirSync(journal.dir).map((f) => readFileSync(path.join(journal.dir, f), 'utf8')).join('');
  assert.doesNotMatch(text, /plain-value|Q1W2E3R4|abcdefghijklmnop/);
  assert.equal(text.includes(home), false);
  assert.match(text, /\{HOME\}/);
});

test('diagnostics rotate under their cap, operations never do, and a failure stays visible', (t) => {
  const home = tmp(t, 'rotate');
  const journal = openJournal({ stateRoot: home, home, diagnosticCap: 4096 });
  journal.diagnostic({ type: 'failure', source: 'denied', code: 'EPERM' });
  for (let i = 0; i < 200; i++) { journal.diagnostic({ type: 'progress', i, pad: 'x'.repeat(40) }); journal.operation({ type: 'receipt', runId: 'r', actionId: 'a' + i }); }
  assert.ok(journal.diagnosticBytes() <= 4096);
  assert.equal(journal.operations().length, 200);
  const small = openJournal({ stateRoot: tmp(t, 'keep'), home });
  small.diagnostic({ type: 'failure', source: 'denied', code: 'EPERM' });
  small.diagnostic({ type: 'progress', i: 1 });
  assert.ok(small.diagnostics().some((e) => e.type === 'failure' && e.source === 'denied'));
});

test('a pending save outlives the process, merges later scans and refuses a stale selection', async (t) => {
  const state = tmp(t, 'pending');
  const first = addRecords(state, 'save-1', [{ identity: 'a', file: 'a.jsonl' }]);
  const mod = new URL('../src/pending.mjs', import.meta.url).href;
  const later = await run({ executable: process.execPath, args: ['--input-type=module', '-e', 'const p = await import(' + JSON.stringify(mod) + '); console.log(JSON.stringify(p.listPending(' + JSON.stringify(state) + ').map((i) => i.id)))'], parse: 'json' });
  assert.deepEqual(later.parsed, ['save-1']);
  const merged = addRecords(state, 'save-1', [{ identity: 'b', file: 'b.jsonl' }]);
  assert.deepEqual(Object.keys(merged.records).sort(), ['a', 'b']);
  const stale = complete(state, 'save-1', first.selection);
  assert.equal(stale.status, 'conflict');
  assert.equal(stale.current, merged.selection);
  assert.equal(complete(state, 'save-1', merged.selection).status, 'changed');
  assert.deepEqual(listPending(state), []);
});

test('a withdrawn draft is never published on retry', (t) => {
  const state = tmp(t, 'withdraw');
  const item = addRecords(state, 'draft-1', [{ identity: 'a' }]);
  withdraw(state, 'draft-1');
  assert.equal(addRecords(state, 'draft-1', [{ identity: 'b' }]).refused, 'withdrawn');
  assert.equal(complete(state, 'draft-1', item.selection).status, 'conflict');
  assert.deepEqual(listPending(state), []);
});

test('migrating an old state root keeps a disabled policy and its pending work, and is idempotent', async (t) => {
  const old = tmp(t, 'old');
  const fresh = path.join(tmp(t, 'new'), 'state');
  await writePolicy(old, { collection: 'disabled' });
  addRecords(old, 'save-1', [{ identity: 'a' }]);
  const first = await migrateStateRoot({ from: old, to: fresh });
  assert.equal(first.status, 'changed');
  assert.deepEqual(await readPolicy(fresh), { collection: 'disabled' });
  assert.deepEqual(listPending(fresh).map((i) => i.id), ['save-1']);
  assert.equal((await migrateStateRoot({ from: old, to: fresh })).status, 'satisfied');
  const noPolicy = tmp(t, 'nopolicy');
  const target = path.join(tmp(t, 'target'), 'state');
  await migrateStateRoot({ from: noPolicy, to: target });
  assert.deepEqual(await readPolicy(target), { collection: 'disabled' });
});
