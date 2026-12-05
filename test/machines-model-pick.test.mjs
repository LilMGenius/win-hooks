import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { modelSettings, pick, THROTTLE_MS } from '../src/machines/model-pick.mjs';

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
