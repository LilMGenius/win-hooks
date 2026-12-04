import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { heldVisual, isVisual, modelSettings, pick, shareLeft, THROTTLE_MS } from '../src/machines/model-pick.mjs';

// The model rule of the queue: the omo file first and never written, then paperthin:modelchk and LilMSkills:model-ladder as hard
// dependencies, and a visual unit forced to the newest Fable. Every model id below is invented.
function home(t, { ladderDue = 0, decisions = null } = {}) {
  const base = mkdtempSync(path.join(os.tmpdir(), 'agenv-model-pick-'));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const skills = path.join(base, '.agents', 'skills');
  mkdirSync(path.join(skills, 'model-ladder', 'scripts'), { recursive: true });
  mkdirSync(path.join(skills, 'modelchk'), { recursive: true });
  mkdirSync(path.join(base, '.omo'));
  mkdirSync(path.join(base, '.opencodex'));
  // The ladder's --due answer: 0 when no decision is past its re-judge date, 1 with the past tasks named.
  writeFileSync(path.join(skills, 'model-ladder', 'scripts', 'ladder.mjs'), 'console.log(' + JSON.stringify(ladderDue ? 'runner-coding' : '') + '); process.exit(' + ladderDue + ');\n');
  writeFileSync(path.join(skills, 'modelchk', 'SKILL.md'), '# modelchk\n');
  writeFileSync(path.join(base, '.omo', 'omo.jsonc'), '// the person\'s own file\n' + JSON.stringify({ '[codex]': { agents: {
    'lazycodex-worker-low': { model: 'claude-sonnet-9-9', reasoning: 'low' },
    'lazycodex-worker-medium': { model: 'claude-opus-9-9', reasoning: 'medium' },
    'lazycodex-worker-high': { model: 'claude-opus-9-9', reasoning: 'high' },
    explorer: { model: 'gpt-9-fast', reasoning: 'medium' },
  } } }, null, 1));
  writeFileSync(path.join(base, '.opencodex', 'config.json'), JSON.stringify({ modelDiscovery: { knownModels: { one: { ids: ['claude-fable-9-1', 'claude-fable-9-2', 'claude-opus-9-9'] }, two: { ids: ['claude-fable-9-3'] } } }, disabledModels: ['two/claude-fable-9-3'] }));
  const files = [];
  if (decisions) { const f = path.join(base, 'eval', 'decision.json'); mkdirSync(path.dirname(f)); writeFileSync(f, JSON.stringify(decisions)); files.push(f); }
  return { base, settings: modelSettings({ decisions: files, whenThrottled: { opus: 'gpt-9-fast' } }, base) };
}
const visual = { id: 'V', model: 'opus', visual: true, files: ['app/src/a.tsx'], minutes: 90 };
const bySkill = { id: 'S', model: 'opus', skills: ['studio:uiux'], files: ['app/src/a.tsx'] };
const coding = { id: 'C', model: 'opus', skills: ['kit:todo-split'], files: ['tools/x.mjs'] };
const docs = { id: 'D', model: 'opus', files: ['GLOSSARY.md'], minutes: 30 };

test('visual: a visual unit, or one naming a uiux skill, runs on the newest Fable the routes enable, at high effort or above', (t) => {
  const { settings } = home(t);
  assert.equal(isVisual(bySkill), true);
  assert.equal(pick(visual, settings).model, 'claude-fable-9-2', 'the disabled route is passed over');
  assert.equal(pick(bySkill, settings).model, 'claude-fable-9-2');
  assert.ok(['high', 'xhigh', 'max'].includes(pick(visual, settings).effort));
  assert.equal(pick(visual, settings).held, false);
});

test('visual preflight: a visual unit that would start on another model is held', () => {
  assert.equal(heldVisual(visual, 'opus'), true);
  assert.equal(heldVisual(visual, 'claude-fable-9-2'), false);
  assert.equal(heldVisual(coding, 'opus'), false);
});

test('omo rungs: a coding unit takes the standard rung and a short markdown unit the fast rung at low effort, each with its basis', (t) => {
  const { settings } = home(t);
  const c = pick(coding, settings), d = pick(docs, settings);
  assert.deepEqual([c.model, c.held], ['opus', false]);
  assert.deepEqual([d.model, d.effort], ['sonnet', 'low']);
  for (const p of [c, d, pick(visual, settings)]) assert.match(p.basis, /^omo\.jsonc \[codex\]\.agents\.lazycodex-worker-\w+ = .*; model-ladder: .*; modelchk: /);
});

test('omo file: it is read and never written', (t) => {
  const { base, settings } = home(t);
  const file = path.join(base, '.omo', 'omo.jsonc');
  const [before, mtime] = [readFileSync(file, 'utf8'), statSync(file).mtimeMs];
  for (const u of [visual, coding, docs]) pick(u, settings);
  assert.deepEqual([readFileSync(file, 'utf8'), statSync(file).mtimeMs], [before, mtime]);
});

test('dependencies: a pick fails when paperthin:modelchk or LilMSkills:model-ladder is missing', (t) => {
  const { base, settings } = home(t);
  rmSync(path.join(base, '.agents', 'skills', 'modelchk'), { recursive: true });
  assert.throws(() => pick(coding, settings), /paperthin:modelchk is missing/);
  const other = home(t);
  rmSync(path.join(other.base, '.agents', 'skills', 'model-ladder'), { recursive: true });
  assert.throws(() => pick(coding, other.settings), /LilMSkills:model-ladder is missing/);
});

test('ladder: a decision for runner-<domain> replaces the omo rung with a model the omo file names, unless it is past its re-judge date', (t) => {
  const decisions = { tasks: { 'runner-coding': { ladder: ['claude-unlisted-1', 'claude-sonnet-9-9'], rejudgeBy: '2099-01-01' } } };
  const fresh = home(t, { decisions });
  assert.equal(pick(coding, fresh.settings).model, 'sonnet');
  assert.match(pick(coding, fresh.settings).basis, /runner-coding ladder picks claude-sonnet-9-9/);
  const past = home(t, { decisions, ladderDue: 1 });
  assert.equal(pick(coding, past.settings).model, 'opus');
  assert.match(pick(coding, past.settings).basis, /past its re-judge date/);
});

test('429: a coding unit whose model hit a 429 within 30 minutes moves to the model named for it, and a visual unit on that Fable is held', (t) => {
  const { settings } = home(t);
  assert.equal(pick(coding, settings, { throttled: { opus: Date.now() } }).model, 'gpt-9-fast');
  assert.equal(pick(coding, settings, { throttled: { opus: Date.now() - THROTTLE_MS - 60000 } }).model, 'opus');
  assert.equal(pick(visual, settings, { throttled: { 'claude-fable-9-2': Date.now() } }).held, true);
});

test('account share: with no Claude share left a coding unit moves to the model named for it; an unreadable share file and an account held out of the rotation count as none', (t) => {
  const { base, settings } = home(t);
  assert.equal(pick(coding, settings, { claudeShareLeft: 0 }).model, 'gpt-9-fast');
  assert.equal(pick(coding, settings, { claudeShareLeft: 12 }).model, 'opus');
  const file = path.join(base, 'share.json');
  writeFileSync(file, JSON.stringify({ hist: [{ w: { a: 50, b: 50 } }, { w: { a: 3, b: 0 } }] }));
  assert.equal(shareLeft(file), 3);
  writeFileSync(file, JSON.stringify({ hist: [{ w: { a: 3, b: 40 } }], held: { b: { at: '2026-01-01T00:00:00.000Z', was: 100 } } }));
  assert.equal(shareLeft(file), 3);
  assert.equal(shareLeft(path.join(base, 'missing.json')), 0);
  assert.equal(shareLeft(null), Infinity);
});

// Root 2026-12-04 09:0x: with five of seven Claude accounts spent until 12-06 and the fleet burning about 16 points of one account's
// weekly share an hour, the last two accounts would run dry about 31 hours before the first reset. Under the reserve a read-only
// or markdown unit runs on the model whenThrottled names, a coding unit stays on Claude until no share is left, and a visual unit
// stays on Fable.
test('reserve: under the Claude reserve a read-only or markdown unit moves to the model named for it, a coding unit stays until none is left', (t) => {
  const { base } = home(t);
  const settings = modelSettings({ whenThrottled: { opus: 'gpt-9-fast', sonnet: 'gpt-9-fast' }, claudeReserve: 200 }, base);
  const reads = { id: 'R', model: 'opus', files: ['out/'], minutes: 60 };
  const under = pick(reads, settings, { claudeShareLeft: 172 });
  assert.equal(under.model, 'gpt-9-fast');
  assert.match(under.basis, /Claude share 172 under the reserve 200/);
  assert.equal(pick(docs, settings, { claudeShareLeft: 172 }).model, 'gpt-9-fast');
  assert.equal(pick(coding, settings, { claudeShareLeft: 172 }).model, 'opus');
  assert.equal(pick(coding, settings, { claudeShareLeft: 0 }).model, 'gpt-9-fast');
  assert.equal(pick(reads, settings, { claudeShareLeft: 250 }).model, 'opus');
  assert.equal(pick(visual, settings, { claudeShareLeft: 172 }).model, 'claude-fable-9-2');
  assert.equal(pick(reads, modelSettings({ whenThrottled: { opus: 'gpt-9-fast' } }, base), { claudeShareLeft: 172 }).model, 'opus', 'no reserve set, no move');
});

// 2026-12-04 11:1x: coggs-module-audit-1204 and both of its relaunches were sent to the reserve's model while that model's only
// account was cooling down, and each ended on a 429 within seconds. A fallback that ended a session on a 429 within 30 minutes
// takes no unit: under the reserve the unit stays on Claude, and with no route left it is held.
test('reserve: a fallback that ended a session on a 429 within 30 min takes no unit', (t) => {
  const { base } = home(t);
  const settings = modelSettings({ whenThrottled: { opus: 'gpt-9-fast' }, claudeReserve: 200 }, base);
  const reads = { id: 'R', model: 'opus', files: ['out/'], minutes: 60 };
  const fallbackHot = { 'gpt-9-fast': Date.now() };
  const stays = pick(reads, settings, { claudeShareLeft: 172, throttled: fallbackHot });
  assert.equal(stays.model, 'opus');
  assert.equal(stays.held, false);
  assert.match(stays.basis, /gpt-9-fast ended a session on 429 within 30 min, so the knowledge unit stays on opus/);
  const bothHot = { ...fallbackHot, opus: Date.now() };
  assert.equal(pick(reads, settings, { claudeShareLeft: 172, throttled: bothHot }).held, true);
  const noShare = pick(coding, settings, { claudeShareLeft: 0, throttled: fallbackHot });
  assert.equal(noShare.held, true);
  assert.match(noShare.why, /no Claude share left and gpt-9-fast ended a session on 429/);
  assert.equal(pick(coding, settings, { throttled: bothHot }).held, true);
  const stale = { 'gpt-9-fast': Date.now() - THROTTLE_MS - 60000 };
  assert.equal(pick(reads, settings, { claudeShareLeft: 172, throttled: stale }).model, 'gpt-9-fast', 'an old 429 no longer holds the fallback back');
});

// Root 2026-12-05 02:5x: a row that names gpt-6.2-astra was moved by the reserve like any other, and rows asking for opus were sent to a
// GPT account that answered 429. A model outside Claude on the row wins; opus or sonnet wins only with modelPinned; a hot row model holds.
test('row model: a model outside Claude on the queue row wins over the reserve, opus wins only when pinned, and a hot row model holds', (t) => {
  const { base } = home(t);
  const settings = modelSettings({ whenThrottled: { opus: 'gpt-9-fast' }, claudeReserve: 200 }, base);
  const reads = (more) => ({ id: 'R', files: ['out/'], minutes: 60, ...more });
  const grok = pick(reads({ model: 'xai/grok-9' }), settings, { claudeShareLeft: 172 });
  assert.deepEqual([grok.model, grok.held], ['grok-9', false]);
  assert.match(grok.basis, /grok-9 named on the queue row, kept over the reserve and the share/);
  assert.equal(pick(reads({ model: 'opus' }), settings, { claudeShareLeft: 172 }).model, 'gpt-9-fast', 'an unpinned opus row still moves under the reserve');
  assert.equal(pick(reads({ model: 'opus', modelPinned: true }), settings, { claudeShareLeft: 172 }).model, 'opus');
  assert.equal(pick({ ...docs, modelPinned: true }, settings).model, 'opus', 'a pinned opus row beats the fast rung');
  const hot = pick(reads({ model: 'grok-9' }), settings, { claudeShareLeft: 172, throttled: { 'grok-9': Date.now() } });
  assert.deepEqual([hot.model, hot.held], ['grok-9', true]);
  assert.match(hot.why, /grok-9 named on the queue row ended a session on 429 within 30 min/);
});

// 2026-12-05 01:25: the one ChatGPT account behind gpt-6.2-astra was hard-locked until 12-10, and with Claude under the reserve every
// read-only unit either stayed on Claude or failed on GPT. The fallback's own fallback (whenThrottled) takes the unit when the first is hot.
test('reserve: when the fallback is hot, the model named for the fallback takes the unit', (t) => {
  const { base } = home(t);
  const settings = modelSettings({ whenThrottled: { opus: 'gpt-9-fast', 'gpt-9-fast': 'grok-9' }, claudeReserve: 200 }, base);
  const reads = { id: 'R', model: 'opus', files: ['out/'], minutes: 60 };
  const gptHot = { 'gpt-9-fast': Date.now() };
  const moved = pick(reads, settings, { claudeShareLeft: 172, throttled: gptHot });
  assert.deepEqual([moved.model, moved.held], ['grok-9', false]);
  assert.match(moved.basis, /a knowledge unit runs as grok-9/);
  assert.equal(pick(reads, settings, { claudeShareLeft: 172 }).model, 'gpt-9-fast', 'a fallback that answers keeps the unit');
  assert.equal(pick(coding, settings, { claudeShareLeft: 0, throttled: gptHot }).model, 'grok-9');
  assert.equal(pick(reads, settings, { claudeShareLeft: 172, throttled: { ...gptHot, 'grok-9': Date.now() } }).model, 'opus', 'both hot: the unit stays on Claude');
});

test('effort pin: a pinned effort replaces the picked one and says so', (t) => {
  const { settings } = home(t);
  const p = pick(coding, settings, { effortPin: 'xhigh' });
  assert.equal(p.effort, 'xhigh');
  assert.match(p.basis, /effort pinned xhigh$/);
});
