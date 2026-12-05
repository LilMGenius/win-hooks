import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { liveModels, modelSettings, pick, THROTTLE_MS } from '../src/machines/model-pick.mjs';

const astra = 'gpt-6.2-astra', sol = 'gpt-6.2-sol', grok = 'xai/grok-4.7';
const now = Date.now();
const room = { admission: () => ({ ok: true, why: 'within daily allowance' }), now };
function home(t, disabledModels = []) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agenv-pick-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const settings = modelSettings({}, root);
  for (const file of [settings.modelchk, settings.ladder, settings.routes, settings.omo]) fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(settings.modelchk, '# modelchk\n');
  fs.writeFileSync(settings.ladder, 'process.exit(0)');
  fs.writeFileSync(settings.omo, JSON.stringify({ '[codex]': { agents: { 'lazycodex-worker-medium': { model: 'opus', reasoning: 'medium' } } } }));
  fs.writeFileSync(settings.routes, JSON.stringify({ modelDiscovery: { knownModels: { relay: { ids: [astra, sol, 'gpt-9-fast', 'grok-9'] }, xai: { ids: ['grok-4.7'] }, cpa: { ids: ['claude-opus-9', 'claude-sonnet-9', 'claude-fable-9-2', 'claude-fable-9-10', 'claude-fable-10'] } } }, disabledModels: ['cpa/claude-fable-10', ...disabledModels] }));
  return settings;
}

test('kind outranks a stale opus default, visual mark and visual skills; log the inference', t => {
  const settings = home(t);
  for (const [u, kind, model, effort] of [
    [{ title: 'Windows service PR upstream', model: 'opus' }, 'upstream-pr', astra, 'medium'],
    [{ title: 'Shelf status tabs: draft count', visual: true, skills: ['studio:uiux'] }, 'ui-fix', astra, 'medium'],
    [{ title: 'Judge the sound direction' }, 'art-sound-judgment', 'claude-fable-9-10', 'high'],
    [{ title: 'Review an architecture change' }, 'review-gate', astra, 'high'],
    [{ title: 'Implement the approved architecture' }, 'engineering', astra, 'medium'],
    [{ title: 'Architecture implementation' }, 'engineering', astra, 'medium'],
    [{ title: '아키텍처 설계 구현' }, 'engineering', astra, 'medium'],
    [{ title: 'Decide the service architecture' }, 'architecture', 'opus', 'medium'],
    [{ title: 'Summarize the architecture decision', files: ['out/'] }, 'read-summary', grok, 'low'],
    [{ title: 'High-reasoning design for the engine' }, 'creative-design', 'claude-fable-9-10', 'high'],
    [{ files: ['src/tab.tsx'], visual: true }, 'ui-fix', astra, 'medium'],
    [{ title: 'close evidence', files: ['out/'] }, 'ledger-evidence', grok, 'low'],
    [{ title: 'close evidence', files: ['package.json'] }, 'engineering', astra, 'medium'],
    [{ title: 'A mixed batch of open items' }, 'engineering', astra, 'medium'],
    [{ kind: 'release-history', title: 'Original brand copy' }, 'release-history', astra, 'high'],
  ]) {
    const p = pick(u, settings, room);
    assert.deepEqual([p.kind, p.model, p.effort, p.held], [kind, model, effort, false]);
    assert.match(p.basis, u.kind ? /explicit/ : /inferred/);
  }
  assert.equal(pick({ kind: 'typo' }, settings, room).held, true);
});

test('missing or exhausted budget holds Claude including pinned Opus and Fable; other kinds do not consult it', t => {
  const s = home(t);
  for (const unit of [{ kind: 'architecture', model: 'opus', modelPinned: true }, { kind: 'brand-copy' }]) {
    assert.equal(pick(unit, s).held, true);
    const p = pick(unit, s, { admission: () => ({ ok: false, why: 'no daily allowance' }) });
    assert.equal(p.held, true); assert.match(p.why, /daily allowance/);
    assert.equal(pick(unit, s, room).held, false);
  }
  assert.equal(pick({ kind: 'bug-fix', model: 'opus', modelPinned: true }, s, room).held, true);
  assert.equal(pick({ kind: 'engineering' }, s, { admission: () => assert.fail('not Claude') }).model, astra);
  assert.equal(pick({ kind: 'creative-design' }, s, { ...room, effortPin: 'low' }).effort, 'high');
});

test('verified exhaustion admits easy work, not a blanket automatic transfer; the owner can still assign a GPT bug fix', t => {
  const s = home(t), depleted = { depleted: true };
  const u = { kind: 'bug-fix', model: 'opus' };
  assert.equal(pick(u, s, depleted).held, true);
  assert.equal(pick({ ...u, model: astra }, s, depleted).held, false);
  for (const kind of ['source-tidy', 'read-summary', 'ledger-evidence', 'research']) assert.equal(pick({ kind }, s, depleted).held, false);
  assert.equal(pick({ kind: 'brand-copy', model: astra }, s, depleted).held, true);
});

test('an explicit non-Claude row keeps its eligible route, even when it is the default; a hot pin holds', t => {
  const s = home(t);
  for (const model of [astra, sol, grok]) {
    const u = { kind: 'read-summary', model };
    assert.equal(pick(u, s).model, model);
    assert.equal(pick(u, s, { now, throttled: { [model]: now } }).held, true);
  }
});

test('throttle: a route-key hold skips that route only until cooldown, without falling off an explicit pin', t => {
  const s = home(t);
  const row = { kind: 'source-tidy', model: sol, routeKey: 'relay-a' };
  const opts = { now, throttledScopes: { 'route:relay-a': now } };
  for (const [unit, at, held] of [[row, now, true], [{ ...row, routeKey: 'relay-b' }, now, false], [{ ...row, routeKey: undefined }, now, false], [row, now + THROTTLE_MS, false]]) {
    const picked = pick(unit, s, { ...opts, now: at });
    assert.deepEqual([picked.model, picked.held], [sol, held]);
  }
});

test('an inferred ordinary kind keeps an existing row pin instead of substituting its automatic pick', t => {
  const s = home(t), unit = { files: ['out/summary.md'] };
  for (const [model, expected] of [['gpt-9-fast', 'gpt-9-fast'], ['grok-9', 'xai/grok-9'], ['opus', 'opus'], ['sonnet', 'sonnet']]) {
    const pinned = { ...unit, model, modelPinned: true };
    assert.deepEqual([pick(pinned, s, room).model, pick(pinned, s, room).held], [expected, false]);
    const hot = pick(pinned, s, { now, throttled: { [model]: now } });
    assert.equal(hot.model, expected);
    assert.match(hot.why, /429/);
  }
  assert.equal(pick({ ...unit, model: 'opus' }, s, room).model, astra);
  assert.equal(pick({ title: 'Original brand copy', model: 'gpt-9-fast' }, s, room).held, true);
});

test('the fallback skips hot/disabled rungs, respects the quality floor, and comes back after cooldown', t => {
  const s = home(t); s.whenThrottled = { [grok]: astra, [astra]: sol, [sol]: 'opus' };
  const cheap = { kind: 'source-tidy' }, opts = { now, throttled: { 'grok-4.7': now, [astra]: now } };
  assert.equal(pick(cheap, s, opts).model, sol);
  assert.equal(pick(cheap, s, { now, throttled: { [grok]: now - THROTTLE_MS } }).model, grok);
  assert.equal(pick(cheap, s, { now, throttled: { ...opts.throttled, [sol]: now } }).held, true);
  assert.equal(pick({ kind: 'ops-stability' }, home(t, ['relay/' + astra, 'relay/' + sol]), room).held, true);
  assert.equal(pick(cheap, home(t, [grok])).model, astra);
  assert.equal(pick({ kind: 'brand-copy' }, s, { ...room, throttled: { 'claude-fable-9-10': now } }).held, true);
});

test('a fresh paired kind decision ranks permitted models only; expired or unrelated decisions cannot promote Claude', t => {
  const s = home(t), file = path.join(path.dirname(s.routes), 'decision.json');
  s.decisions = [file];
  fs.writeFileSync(file, JSON.stringify({ tasks: { 'runner-coding': { ladder: ['opus'] }, 'runner-bug-fix': { ladder: ['opus', sol, astra], rejudgeBy: '2099-01-01' } } }));
  assert.equal(pick({ kind: 'bug-fix' }, s).model, sol);
  fs.writeFileSync(s.ladder, "console.log('due for re-judging: runner-bug-fix'); process.exit(1)");
  assert.equal(pick({ kind: 'bug-fix' }, s).model, astra);
  fs.rmSync(s.modelchk); assert.throws(() => pick({}, s), /modelchk/);
  fs.writeFileSync(s.modelchk, '# modelchk'); fs.rmSync(s.ladder); assert.throws(() => pick({}, s), /model-ladder/);
});


// 2026-12-05 22:08: opencodex's config listed no openai model (its openai discovery row had held no id since 12-02) while its
// /v1/models served gpt-6.2-sol, and the watcher held every GPT unit as 'gpt-6.2-sol unavailable' with 46 seats free.
function openaiUnlisted(t) {
  const s = home(t);
  fs.writeFileSync(s.routes, JSON.stringify({ modelDiscovery: { knownModels: { openai: { ids: [] }, cpa: { ids: ['claude-opus-9'] }, xai: { ids: ['grok-4.7'] } } }, disabledModels: ['gpt-6.1-sol', 'xai/grok-4.6'] }));
  return s;
}
const mixed = { title: 'A mixed batch of open items', model: sol };

test('a GPT row model opencodex serves is picked though its discovery rows list no openai model', t => {
  const s = openaiUnlisted(t);
  const p = pick(mixed, s, { ...room, listModels: () => [sol, sol + '--fast', 'cpa/claude-opus-9', grok] });
  assert.deepEqual([p.model, p.held], [sol, false]);
  const gone = pick(mixed, s, { ...room, listModels: () => ['gpt-6-luna'] });
  assert.equal(gone.held, true); assert.match(gone.why, /gpt-6\.2-sol unavailable/);
  assert.equal(pick({ ...mixed, model: 'gpt-6.1-sol' }, s, { ...room, listModels: () => ['gpt-6.1-sol'] }).held, true);
});

test('an unreadable model list keeps the row model with an alert instead of holding the queue', t => {
  const s = openaiUnlisted(t);
  const p = pick(mixed, s, { ...room, listModels: () => null });
  assert.deepEqual([p.model, p.held], [sol, false]);
  assert.match(p.alert, /model list unreadable/);
  assert.equal(pick({ ...mixed, model: 'gpt-6.1-sol' }, s, { ...room, listModels: () => null }).held, true);
  fs.writeFileSync(s.routes, '{ not json');
  const q = pick(mixed, s, { ...room, listModels: () => null });
  assert.deepEqual([q.model, q.held], [sol, false]);
  assert.equal(pick(mixed, s, room).held, true);
});

test('liveModels answers null when opencodex does not answer', () => {
  assert.equal(liveModels('http://127.0.0.1:9/v1', 0), null);
  assert.equal(liveModels(null), null);
});

