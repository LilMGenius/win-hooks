import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { EXIT, KINDS, STATUSES, STATUS_EXIT, SchemaError, assertLocalRefs, exitCodeFor, parse, validate } from '../src/schema.mjs';

const fixture = (kind) => JSON.parse(readFileSync(new URL('./fixtures/schema/' + kind + '.json', import.meta.url), 'utf8'));
const rejects = (kind, data, keyword) => {
  const out = validate(kind, data);
  assert.equal(out.ok, false, kind + ' accepted ' + JSON.stringify(data).slice(0, 120));
  if (keyword) assert.ok(out.errors.some((e) => e.keyword === keyword), JSON.stringify(out.errors));
};

test('every canonical fixture passes', () => {
  for (const kind of KINDS) assert.deepEqual(validate(kind, fixture(kind)), { ok: true, errors: [] }, kind);
});

test('an unknown schemaVersion fails closed for every kind', () => {
  for (const kind of KINDS) {
    rejects(kind, { ...fixture(kind), schemaVersion: 2 }, 'const');
    const { schemaVersion, ...missing } = fixture(kind);
    rejects(kind, missing, 'required');
  }
});

test('an unknown property fails closed at the top and inside nested objects', () => {
  for (const kind of KINDS) rejects(kind, { ...fixture(kind), extra: true }, 'additionalProperties');
  rejects('result', { ...fixture('result'), observations: { ...fixture('result').observations, healthy: true } }, 'additionalProperties');
  rejects('profile', { ...fixture('profile'), tools: [{ id: 'codex', version: '1.0.0', url: 'https://example.com/x.exe' }] }, 'additionalProperties');
});

test('executable hooks and credentials cannot enter settings, at any depth', () => {
  const p = fixture('profile');
  rejects('profile', { ...p, settings: { codex: { hooks: { SessionStart: 'x' } } } });
  rejects('profile', { ...p, settings: { codex: { nested: { deeper: { postinstall: 'curl example.com' } } } } });
  rejects('profile', { ...p, settings: { codex: { list: [{ command: 'rm' }] } } });
  rejects('private-save', { ...fixture('private-save'), settings: { codex: { apiKey: 'x' } } });
  rejects('action', { ...fixture('action'), inputs: { script: 'x' } });
});

test('values are never coerced and versions are pinned', () => {
  rejects('profile', { ...fixture('profile'), collectionWindow: { maxAgeDays: '30' } }, 'type');
  rejects('profile', { ...fixture('profile'), collectionWindow: { maxAgeDays: 0 } }, 'minimum');
  for (const version of ['^1.2.3', '~1.2', '*', '>=1', '1.x || 2']) rejects('profile', { ...fixture('profile'), tools: [{ id: 'codex', version }] }, 'pattern');
});

test('paths that traverse or are absolute fail', () => {
  const s = fixture('private-save');
  for (const path of ['../outside.json', 'profiles/../../x.json', '/etc/passwd', 'C:/x.json', 'profiles\\..\\x.json']) {
    rejects('private-save', { ...s, profileRevision: { ...s.profileRevision, path } }, 'pattern');
  }
});

test('a remote $ref is refused in schemas and inert in data, without any network request', () => {
  assert.throws(() => assertLocalRefs({ properties: { a: { $ref: 'https://example.com/s.json' } } }), /outside this package/);
  assert.doesNotThrow(() => assertLocalRefs({ $ref: 'urn:agenv:common#/$defs/sha256', items: [{ $ref: '#/x' }] }));
  const realFetch = globalThis.fetch;
  let fetched = 0;
  globalThis.fetch = () => { fetched++; throw new Error('network'); };
  try {
    rejects('profile', { ...fixture('profile'), settings: { codex: { $ref: 'https://example.com/s.json' } } });
    rejects('profile', { $ref: 'https://example.com/profile.json' });
  } finally {
    globalThis.fetch = realFetch;
  }
  assert.equal(fetched, 0);
});

test('every result status maps to exactly one exit code', () => {
  assert.deepEqual(Object.keys(STATUS_EXIT).sort(), [...STATUSES].sort());
  assert.deepEqual(new Set(Object.values(STATUS_EXIT)), new Set([EXIT.ok, EXIT.userAction, EXIT.conflict, EXIT.failure, EXIT.cancelled]));
});

test('the process exit reports the most severe result', () => {
  const r = (status) => ({ ...fixture('result'), status });
  assert.equal(exitCodeFor([r('satisfied'), r('changed')]), 0);
  assert.equal(exitCodeFor([r('satisfied'), r('needs-auth')]), 3);
  assert.equal(exitCodeFor([r('needs-consent'), r('conflict')]), 4);
  assert.equal(exitCodeFor([r('conflict'), r('unsupported')]), 5);
  assert.equal(exitCodeFor([r('failed'), r('cancelled'), r('satisfied')]), 130);
  assert.equal(exitCodeFor([]), 2);
  assert.throws(() => exitCodeFor([r('skipped')]), (e) => e instanceof SchemaError && e.exitCode === 2);
  assert.throws(() => parse('action', {}), (e) => e instanceof SchemaError && e.exitCode === 2);
});
