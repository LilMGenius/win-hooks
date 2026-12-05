import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync, existsSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { applyOptions, candidatesFor, chooseUnits, fillPass, forRunners, namedSkills, overlaps, promptText, readFleet, runnerLimits, runNameOf, runnableBy, runPreflight, touched, waitingUnits, watchQueue } from '../src/machines/queue.mjs';

// The queue's decisions, one test per decision point (docs/MACHINES.md, the queue). Every value is invented: runner ids, hosts and folders.
const RUNNERS = [{ id: 'RUNNER-A', host: 'runner-a.example', machine: 'MACHINE-A', gpu: true }, { id: 'RUNNER-B', host: 'runner-b.example', machine: 'MACHINE-B', gpu: false }];
const unit = (id, more = {}) => ({ id, name: id.toLowerCase(), repository: 'project', base: 'project@origin/main', machineClass: 'any runner', startNow: 'queued', files: ['src/' + id + '.mjs'], prompt: 'prompts/' + id + '.md', minutes: 30, ...more });
const load = (running, more = {}) => ({ running, freeGB: 20, names: [], skills: new Set(['known-skill']), ...more });
const choose = (units, more = {}) => chooseUnits({ units, state: { launched: {}, skip: [], hold: [] }, runners: RUNNERS, loads: { 'RUNNER-A': load(0), 'RUNNER-B': load(0) }, cap: 6, minFreeGB: 3, hasCheckout: () => true, commitOf: async () => 'a'.repeat(40), wantsOf: () => [], ...more });

test('overlap: two units of one repository collide when one touches a prefix of the other, out/ aside', () => {
  assert.equal(overlaps(unit('U1', { files: ['src/a/*'] }), unit('U2', { files: ['src/a/b.mjs'] })), true);
  assert.equal(overlaps(unit('U1', { files: ['out/report.md'] }), unit('U2', { files: ['out/report.md'] })), false);
  assert.equal(overlaps(unit('U1', { files: ['src/a.mjs'] }), unit('U2', { repository: 'other', files: ['src/a.mjs'] })), false);
});

test('overlap: units marked parallelSafe on both sides never collide', () => {
  assert.equal(overlaps(unit('U1', { files: ['docs/x.md'], parallelSafe: true }), unit('U2', { files: ['docs/x.md'], parallelSafe: true })), false);
  assert.equal(overlaps(unit('U1', { files: ['docs/x.md'], parallelSafe: true }), unit('U2', { files: ['docs/x.md'] })), true);
});

test('overlap: two batch units collide only on the same ledger file or when either names none', () => {
  const batch = (id, ledger) => unit(id, { files: ['project (batch; one batch per repository at a time)'], ledgerEntry: ledger });
  assert.equal(overlaps(batch('U1', 'project TODO.a.local.md lines 3'), batch('U2', 'project TODO.b.local.md lines 9')), false);
  assert.equal(overlaps(batch('U1', 'project TODO.a.local.md lines 3'), batch('U2', 'project TODO.a.local.md lines 9')), true);
  assert.equal(overlaps(batch('U1', 'project lines 3'), batch('U2', 'project TODO.b.local.md lines 9')), true);
});

test('runner units: a unit kept for the person\'s own machine never goes to a runner', () => {
  assert.equal(forRunners(unit('U1', { machineClass: 'leader' })), false);
  assert.equal(forRunners(unit('U1', { startNow: 'leader lane, after the login unit' })), false);
  assert.equal(forRunners(unit('U1')), true);
});

test('surface: a files word that is no path names no surface, so it collides with nothing', () => {
  assert.deepEqual(touched(unit('U1', { files: ['the publish sheet and its copy', 'apps/src/sheet.tsx', 'README.md', 'docs/*', 'Console/Operator/Shelf', '/api/publish'] })), ['apps/src/sheet.tsx', 'README.md', 'docs/', 'Console/Operator/Shelf', '/api/publish']);
  assert.equal(overlaps(unit('U1', { files: ['the sheet'] }), unit('U2', { files: ['theme/colors.css'] })), false);
  assert.equal(overlaps(unit('U1', { files: ['Console/Operator'] }), unit('U2', { files: ['Console/Operator/Shelf'] })), true);
});

test('ledger entry: one entry has one live dispatch, so a unit whose entry a running or picked unit serves waits', async () => {
  const units = [unit('U1', { ledgerEntry: 'project TODO.a.local.md P1-01' }), unit('U2', { ledgerEntry: 'project TODO.a.local.md P1-01' }), unit('U3', { ledgerEntry: 'project TODO.a.local.md P1-02' })];
  assert.deepEqual((await choose(units)).picks.map((p) => p.unit.id), ['U1', 'U3']);
  const running = await choose([unit('U9', { ledgerEntry: 'project TODO.a.local.md P1-02', files: ['x/y.md'] }), ...units.slice(2)], { running: ['U9'], state: { launched: { U9: { name: 'u9' } } } });
  assert.deepEqual(running.picks, []);
});

test('ledger entry: parallel-safe units without repository edits fill free slots beside picked and running peers', async () => {
  const audit = (id, files, ledgerEntry = 'project TODO.a.local.md P1-01') => unit(id, { files, ledgerEntry, parallelSafe: true });
  const units = [audit('U1', ['out/report.md']), audit('U2', ['out/report.md'], 'project TODO.a.local.md P1-01; cut: interrupted'), audit('U3', ['../out/report.md']), audit('U4', [])];
  const samePass = await choose(units, { cap: 1 });
  assert.deepEqual(samePass.picks.map((p) => [p.unit.id, p.runner]), [['U1', 'RUNNER-A'], ['U2', 'RUNNER-B']]);
  assert.deepEqual([...samePass.waits], [], 'a full runner does not count as a ledger wait');
  const nextPass = await choose(units, { running: ['U1'], state: { launched: { U1: { name: 'u1' } } }, loads: { 'RUNNER-A': load(1), 'RUNNER-B': load(0) } });
  assert.deepEqual(nextPass.picks.map((p) => p.unit.id), ['U2', 'U3', 'U4']);
  assert.deepEqual([...nextPass.waits], []);
});

test('ledger entry: either peer can require exclusive dispatch, even if the other only writes out/', async () => {
  const ledgerEntry = 'project TODO.a.local.md P1-01';
  const audit = (id) => unit(id, { ledgerEntry, files: ['out/report.md'], parallelSafe: true });
  for (const declaration of [
    { files: ['out/report.md', 'src/change.mjs'] },
    { files: ['out/../src/change.mjs'] },
    { files: ['Makefile'] },
    { files: ['*'] },
    { files: ['project (batch; files named before the first edit)'] },
    { files: ['out/report.md'], parallelSafe: false },
  ]) {
    const exclusive = unit('U2', { ledgerEntry, parallelSafe: true, ...declaration });
    for (const [first, next] of [[audit('U1'), exclusive], [exclusive, audit('U1')]]) {
      const result = await choose([first, next]);
      assert.deepEqual(result.picks.map((p) => p.unit.id), [first.id], JSON.stringify(declaration));
      assert.equal(result.waits.get(next.id)?.reason, 'ledger entry already served by ' + first.id);
    }
  }
  const running = await choose([audit('U1'), unit('U2', { ledgerEntry, parallelSafe: true }), audit('U3')], {
    running: ['U1', 'U2'], state: { launched: { U1: { name: 'u1' }, U2: { name: 'u2' } } },
  });
  assert.deepEqual(running.picks, []);
  assert.equal(running.waits.get('U3')?.reason, 'ledger entry already served by U2');
});

test('dispatch check: a unit it lets go carries the check\'s block, and a unit it holds is logged once and leaves its slot to the next unit', async () => {
  const units = [unit('U1'), unit('U2'), unit('U3')];
  const preflightOf = async (u) => (u.id === 'U2' ? { ok: false, why: 'exit 1, P6-01 shares cloud/src/publish.ts unlinked' } : { ok: true, block: 'brief for ' + u.id });
  const r = await choose(units, { preflightOf, loads: { 'RUNNER-A': load(4), 'RUNNER-B': load(6) } });
  assert.deepEqual(r.picks.map((p) => [p.unit.id, p.block]), [['U1', 'brief for U1'], ['U3', 'brief for U3']]);
  assert.deepEqual(r.notes, ['dispatch check held U2: exit 1, P6-01 shares cloud/src/publish.ts unlinked']);
  const again = await choose(units, { preflightOf, loads: { 'RUNNER-A': load(4), 'RUNNER-B': load(6) }, state: { launched: {}, preflightHeld: r.preflightHeld } });
  assert.deepEqual(again.notes, []);
});

test('dispatch check: a batch whose files name no path starts without it and the log says so, while any other unit naming no path is checked', async () => {
  const batch = unit('B1', { files: ['project (batch; one batch per repository at a time, files named in STATUS.md before the first edit)'], ledgerEntry: 'project TODO.rows.local.md lines 3, 5' });
  const prose = unit('U2', { files: ['the screen'], ledgerEntry: 'project TODO.screens.local.md P1-01' });
  const asked = [];
  const preflightOf = async (u) => { asked.push(u.id); return { ok: false, why: 'exit 1, no surface' }; };
  const r = await choose([batch, prose], { preflightOf });
  assert.deepEqual(r.picks.map((p) => [p.unit.id, p.block]), [['B1', null]]);
  assert.deepEqual(asked, ['U2']);
  assert.deepEqual(r.notes, ['dispatch check passed over B1: a batch whose files name no path, so the batch rule decides what runs beside it', 'dispatch check held U2: exit 1, no surface']);
  assert.deepEqual((await choose([batch], {})).notes, [], 'without a dispatch check there is nothing to pass over');
});

test('state options: skip and hold persist, release frees a hold, retry counts and forgets the launch under a new run name', () => {
  const state = { launched: { U3: { name: 'u3' } }, skip: ['U9'], hold: ['U4', 'U5'] };
  applyOptions(state, { skip: ['U1'], hold: ['U2'], release: ['U4'], retry: ['U3'] });
  assert.deepEqual(state.skip, ['U9', 'U1']);
  assert.deepEqual(state.hold, ['U5', 'U2']);
  assert.equal(state.launched.U3, undefined);
  assert.equal(runNameOf(unit('U3'), state), 'u3-r1');
  applyOptions(state, { retry: ['U3'] });
  assert.equal(runNameOf(unit('U3'), state), 'u3-r2');
  assert.equal(runNameOf(unit('U1'), state), 'u1');
});

test('skill names: a prompt names a skill as $name or namespace:name, and only skills this machine has count', () => {
  const roster = { names: new Set(['todo-split', 'uiux', 'test']), spaces: new Set(['kit', 'studio']) };
  const text = 'Use $todo-split and studio:uiux. Run node:test and read C:/kit:test, kit:unknown, $missing.';
  assert.deepEqual(namedSkills(text, roster).sort(), ['todo-split', 'uiux']);
});

test('skill names: a skill the founder names inside a brief\'s 대표님 원문 section is his words, not a skill the unit runs', () => {
  const roster = { names: new Set(['todo-split', 'uiux', 'ast-grep', 'ulw-execute']), spaces: new Set(['kit', 'omo']) };
  const text = ['Run $todo-split on the ledger.', '', '## 대표님 원문', '', '### PROMPT-20261204-080315', '', '```text', 'fork it and run $ast-grep and omo:ulw-execute on it', '```', '', '## 같은 낱말의 대표님 판정', '', 'Then kit:uiux reads the page.'].join('\n');
  assert.deepEqual(namedSkills(text, roster).sort(), ['todo-split', 'uiux']);
});

test('placement: --place wins, a GPU unit goes to the GPU runners, a named runner while it has room, else the most free slots first', () => {
  const free = { 'RUNNER-A': 1, 'RUNNER-B': 4 };
  assert.deepEqual(candidatesFor(unit('U1'), RUNNERS, free, { U1: 'RUNNER-A' }), ['RUNNER-A']);
  assert.deepEqual(candidatesFor(unit('U1', { machineClass: 'GPU runner' }), RUNNERS, free), ['RUNNER-A']);
  assert.deepEqual(candidatesFor(unit('U1', { machineClass: 'runner with RUNNER-A' }), RUNNERS, free), ['RUNNER-A']);
  assert.deepEqual(candidatesFor(unit('U1', { startNow: 'start on MACHINE-A' }), RUNNERS, free), ['RUNNER-A']);
  assert.deepEqual(candidatesFor(unit('U1', { startNow: 'start on MACHINE-A' }), RUNNERS, { ...free, 'RUNNER-A': 0 }), ['RUNNER-B', 'RUNNER-A']);
  assert.deepEqual(candidatesFor(unit('U1'), RUNNERS, free), ['RUNNER-B', 'RUNNER-A']);
  assert.deepEqual(candidatesFor(unit('U1'), RUNNERS, { 'RUNNER-A': 2, 'RUNNER-B': 2 }), ['RUNNER-A', 'RUNNER-B'], 'a tie keeps the settings order');
});

test('slots: a pass fills free slots in queue order, each pick takes one, and a runner under its free memory floor or unread has none', async () => {
  const units = ['U1', 'U2', 'U3', 'U4'].map((id) => unit(id));
  const two = await choose(units, { loads: { 'RUNNER-A': load(5), 'RUNNER-B': load(5) } });
  assert.deepEqual(two.picks.map((p) => p.unit.id + '@' + p.runner), ['U1@RUNNER-A', 'U2@RUNNER-B']);
  assert.deepEqual(two.free, { 'RUNNER-A': 0, 'RUNNER-B': 0 });
  const low = await choose(units, { loads: { 'RUNNER-A': load(0, { freeGB: 2 }), 'RUNNER-B': null } });
  assert.deepEqual(low.picks, []);
  const capped = await choose(units, { loads: { 'RUNNER-A': load(0), 'RUNNER-B': load(0) }, cap: 1 });
  assert.deepEqual(capped.picks.map((p) => p.runner), ['RUNNER-A', 'RUNNER-B']);
});

test('autofill: a dry watch pass appends bounded candidates and launches from the replenished queue', async (t) => {
  const w = world(t);
  w.units([]);
  const fleet = w.fleet();
  const selector = path.join(w.base, 'selector.mjs');
  const draft = (id) => ({ ledgerEntry: 'project TODO.local.md P1-' + id, title: 'Fix an example', repository: 'project', id: 'AUTO-' + id, name: 'auto-' + id, files: ['src/' + id + '.mjs'], promptText: '# Fixture prompt\n' });
  writeFileSync(selector, `
    import { readFileSync } from 'node:fs';
    const request = JSON.parse(readFileSync(0, 'utf8'));
    if (request.limit !== 2 || request.waiting !== 0 || request.freeSeats !== 1) process.exit(3);
    console.log(JSON.stringify({ candidates: ${JSON.stringify(['01', '02', '03'].map(draft))} }));
  `);
  fleet.autofill = { command: ['node', selector] };
  const stop = new AbortController();
  const ctx = { fleet, queueFile: w.queueFile, io: w.io({ readLoads: async () => ({ 'RUNNER-A': load(5), 'RUNNER-B': load(6) }) }) };
  await fillPass({ ...ctx, shadow: true });
  assert.deepEqual(JSON.parse(readFileSync(w.queueFile, 'utf8')).units, []);
  await watchQueue({ ...ctx, onLine: (line) => { if (line.includes('pass done:')) stop.abort(); } }, { signal: AbortSignal.any([stop.signal, AbortSignal.timeout(5000)]), gapMs: 1 });
  const units = JSON.parse(readFileSync(w.queueFile, 'utf8')).units;
  assert.deepEqual(units.map((u) => u.id), ['AUTO-01', 'AUTO-02']);
  assert.deepEqual(w.calls.started.map((s) => s.name), ['auto-01']);
  assert.deepEqual(units.map((u) => [u.model, u.effort]), [['gpt-6.2-sol', 'high'], ['gpt-6.2-sol', 'high']]);
  assert.equal(readFileSync(path.resolve(fleet.inputsRoot, units[0].prompt), 'utf8'), '# Fixture prompt\n');
});

test('runner limits: each runner keeps its own session cap and free memory floor, and --cap replaces every cap for the pass', async () => {
  const runners = [{ ...RUNNERS[0], cap: 1, minFreeGB: 3 }, { ...RUNNERS[1], cap: 4, minFreeGB: 16 }];
  const units = ['U1', 'U2', 'U3', 'U4', 'U5'].map((id) => unit(id));
  const own = await choose(units, { runners, loads: { 'RUNNER-A': load(0), 'RUNNER-B': load(1, { freeGB: 20 }) } });
  assert.deepEqual(own.free, { 'RUNNER-A': 0, 'RUNNER-B': 0 });
  assert.deepEqual(own.picks.map((p) => p.runner).sort(), ['RUNNER-A', 'RUNNER-B', 'RUNNER-B', 'RUNNER-B']);
  const floor = await choose(units, { runners, loads: { 'RUNNER-A': load(0), 'RUNNER-B': load(0, { freeGB: 15 }) } });
  assert.deepEqual(floor.picks.map((p) => p.runner), ['RUNNER-A'], 'under its 16 GB floor RUNNER-B takes nothing');
  const override = await choose(units, { runners, capOverride: 2, loads: { 'RUNNER-A': load(0), 'RUNNER-B': load(0, { freeGB: 20 }) } });
  assert.deepEqual(override.free, { 'RUNNER-A': 0, 'RUNNER-B': 0 });
  assert.equal(override.picks.length, 4);
});

test('visual reserve: a runner that avoids visual work takes no visual or GPU unit, unless --place names it', async () => {
  const runners = [{ ...RUNNERS[0], avoidVisual: false }, { ...RUNNERS[1], gpu: true, avoidVisual: true }];
  const free = { 'RUNNER-A': 0, 'RUNNER-B': 6 };
  assert.deepEqual(candidatesFor(unit('U1', { visual: true }), runners, free), ['RUNNER-A']);
  assert.deepEqual(candidatesFor(unit('U1', { skills: ['studio:uiux'] }), runners, free), ['RUNNER-A']);
  assert.deepEqual(candidatesFor(unit('U1', { machineClass: 'GPU runner' }), runners, free), ['RUNNER-A']);
  assert.deepEqual(candidatesFor(unit('U1', { visual: true, startNow: 'start on MACHINE-B' }), runners, free), ['RUNNER-A']);
  assert.deepEqual(candidatesFor(unit('U1'), runners, free), ['RUNNER-B', 'RUNNER-A']);
  assert.deepEqual(candidatesFor(unit('U1', { visual: true }), runners, free, { U1: 'RUNNER-B' }), ['RUNNER-B']);
  const waits = await choose([unit('U1', { visual: true })], { runners, loads: { 'RUNNER-A': load(6), 'RUNNER-B': load(0) } });
  assert.deepEqual(waits.picks, [], 'a visual unit waits for the runner that takes it');
});

test('register: a runner\'s row in the register of machines sets its limits over the settings, and a bad value is refused', () => {
  const defaults = { cap: 6, minFreeGB: 3 };
  assert.deepEqual(runnerLimits({ id: 'A' }, null, defaults), { cap: 6, minFreeGB: 3, priority: null, avoidVisual: false });
  assert.deepEqual(runnerLimits({ id: 'A', cap: 4, priority: 'Normal' }, { sessionCap: 5, reserveFreeGB: 16, sessionPriority: 'BelowNormal', avoidVisual: true }, defaults), { cap: 5, minFreeGB: 16, priority: 'BelowNormal', avoidVisual: true });
  assert.deepEqual(runnerLimits({ id: 'A', cap: 4, minFreeGB: 8 }, { sessionCap: 2 }, defaults), { cap: 2, minFreeGB: 8, priority: null, avoidVisual: false });
  assert.throws(() => runnerLimits({ id: 'A', priority: 'High' }, null, defaults), /priority is one of Idle, BelowNormal, Normal, AboveNormal/);
  assert.throws(() => runnerLimits({ id: 'A' }, { sessionCap: 2.5 }, defaults), /whole number/);
});

// On 2026-12-04 the person's own laptop froze in a game while about 80 agent node and chrome processes ran on it; the queue starts no
// unit there (leader 04:4x). Every machine name here is invented.
const LEADER_RUNNERS = [...RUNNERS, { id: 'RUNNER-L', host: 'runner-l.example', machine: 'MACHINE-L', gpu: true }];
const plantRegister = (w, rows, runners = LEADER_RUNNERS) => {
  const register = path.join(w.base, 'machines.json');
  writeFileSync(register, JSON.stringify({ machines: rows }));
  writeFileSync(w.fleetFile, JSON.stringify({ runners, runnerRoot: 'C:/runner', workspace: w.workspace, agentCli: 'agents/cli/agent.exe', routes: { claude: 'http://127.0.0.1:9', gpt: 'http://127.0.0.1:8' }, register }));
};

test('leader: the register\'s leader row makes its runner the leader, with no session slot; this machine is the leader when the register says so', (t) => {
  const w = world(t);
  plantRegister(w, [{ id: 'lead', host: 'machine-l', role: 'leader (the person\'s own laptop)' }, { id: 'a', host: 'MACHINE-A', role: 'runner' }]);
  const fleet = w.fleet();
  assert.deepEqual(fleet.runners.map((r) => [r.id, r.cap, Boolean(r.leader)]), [['RUNNER-A', 6, false], ['RUNNER-B', 6, false], ['RUNNER-L', 0, true]]);
  assert.match(fleet.runners[2].leader, /register row lead has role "leader/);
  assert.deepEqual(fleet.leaders, ['machine-l']);
  // A runner that is this machine (localhost, or this machine's own name) is the leader when the register names this machine as leader.
  const local = [...RUNNERS, { id: 'HERE', host: 'localhost' }, { id: 'SELF', host: 'self.example', machine: 'THIS-PC' }];
  plantRegister(w, [{ id: 'me', host: 'this-pc', role: 'leader' }], local);
  const here = readFleet(w.fleetFile, { queueFile: w.queueFile, home: w.home, hostname: 'THIS-PC' });
  assert.deepEqual(here.runners.map((r) => [r.id, Boolean(r.leader)]), [['RUNNER-A', false], ['RUNNER-B', false], ['HERE', true], ['SELF', true]]);
  assert.match(here.runners[2].leader, /it is this machine \(THIS-PC\), the leader in the register/);
  // agenv machine register --host keeps what it was given: a leader registered with --host local is this machine, and one registered by
  // its ssh host makes the runner reached through that host the leader.
  plantRegister(w, [{ id: 'me', host: 'local', role: 'leader' }, { id: 'lap', host: 'lap.example', role: 'Leader laptop' }], [...local.slice(0, 3), { id: 'LAP', host: 'lap.example' }]);
  const kept = readFleet(w.fleetFile, { queueFile: w.queueFile, home: w.home, hostname: 'THIS-PC' });
  assert.deepEqual(kept.leaders, ['THIS-PC', 'lap.example']);
  assert.deepEqual(kept.runners.map((r) => [r.id, r.leader]), [['RUNNER-A', null], ['RUNNER-B', null], ['HERE', 'it is this machine (THIS-PC), the leader in the register'], ['LAP', 'its ssh host lap.example is the leader in the register']]);
  // Without a leader row, this machine is no leader, and a settings role says it as well as a register row.
  plantRegister(w, [{ id: 'me', host: 'this-pc', role: 'runner' }], [...local.slice(0, 3), { id: 'OWN', host: 'own.example', role: 'leader' }]);
  const plain = readFleet(w.fleetFile, { queueFile: w.queueFile, home: w.home, hostname: 'THIS-PC' });
  assert.deepEqual(plain.runners.map((r) => [r.id, Boolean(r.leader)]), [['RUNNER-A', false], ['RUNNER-B', false], ['HERE', false], ['OWN', true]]);
});

test('leader: a pass starts no unit on the leader even when only the leader has a free slot, and says so in the pass line', async (t) => {
  const w = world(t);
  w.units([unit('U1'), unit('U2', { machineClass: 'GPU' })]);
  plantRegister(w, [{ id: 'lead', host: 'MACHINE-L', role: 'leader' }]);
  const fleet = w.fleet();
  const io = w.io({ readLoads: async () => ({ 'RUNNER-A': load(6), 'RUNNER-B': load(6), 'RUNNER-L': load(0) }) });
  const r = await fillPass({ fleet, queueFile: w.queueFile, io });
  assert.deepEqual([r.picks, r.launched, w.calls.started], [[], [], []], 'the free leader slot places no unit there');
  const log = readFileSync(fleet.log, 'utf8');
  assert.match(log, /RUNNER-L leader, takes no unit \(its register row lead has role "leader"\), 0 sessions/);
  assert.match(log, /pass done: launched none, 0 started so far, 2 waiting, free RUNNER-A 0 RUNNER-B 0 RUNNER-L 0/);
  const capped = await fillPass({ fleet, queueFile: w.queueFile, io: w.io({ readLoads: async () => ({ 'RUNNER-A': load(6), 'RUNNER-B': load(6), 'RUNNER-L': load(0) }) }), shadow: true, options: { cap: '6' } });
  assert.deepEqual([capped.picks, capped.free], [[], { 'RUNNER-A': 0, 'RUNNER-B': 0, 'RUNNER-L': 0 }], '--cap gives the leader no slot');
  // A runner with room takes the unit the leader could not.
  const next = await fillPass({ fleet, queueFile: w.queueFile, io: w.io({ readLoads: async () => ({ 'RUNNER-A': load(0), 'RUNNER-B': load(6), 'RUNNER-L': load(0) }) }) });
  assert.deepEqual(next.picks, [{ id: 'U1', runner: 'RUNNER-A' }, { id: 'U2', runner: 'RUNNER-A' }]);
});

test('leader: a unit placed on the leader by --place, its start note or its class is refused with one log line, never moved or started', async () => {
  const runners = [{ ...RUNNERS[0], leader: null }, { ...RUNNERS[1], leader: null }, { id: 'RUNNER-L', host: 'runner-l.example', machine: 'MACHINE-L', gpu: true, cap: 0, leader: 'its settings role is "leader"' }];
  const loads = { 'RUNNER-A': load(0), 'RUNNER-B': load(0), 'RUNNER-L': load(0) };
  const units = [unit('U1'), unit('U2', { startNow: 'start on machine-l now' }), unit('U3', { machineClass: 'RUNNER-L GPU' }), unit('U4', { machineClass: 'leader' }), unit('U5', { startNow: 'queued; any runner, not the leader' }), unit('U6', { startNow: 'MACHINE-LX' }), unit('U7', { startNow: 'on DESK-HOME' })];
  const r = await choose(units, { runners, loads, place: { U1: 'RUNNER-L' }, leaders: ['DESK-HOME'] });
  assert.deepEqual(r.picks.map((p) => [p.unit.id, p.runner]), [['U5', 'RUNNER-A'], ['U6', 'RUNNER-B']], 'the leader lane unit stays unlaunched as before, and a note that only says the word leader is no placement');
  assert.deepEqual(r.notes, [
    'launch REFUSED U1: --place names RUNNER-L, the leader (its settings role is "leader"); the queue starts no unit on the leader',
    'launch REFUSED U2: its start note names MACHINE-L, the leader; the queue starts no unit on the leader',
    'launch REFUSED U3: its machineClass names RUNNER-L, the leader; the queue starts no unit on the leader',
    'launch REFUSED U7: its start note names DESK-HOME, the leader; the queue starts no unit on the leader',
  ]);
  assert.deepEqual(Object.keys(r.leaderRefused), ['U1', 'U2', 'U3', 'U7']);
  const again = await choose(units, { runners, loads, place: { U1: 'RUNNER-L' }, leaders: ['DESK-HOME'], state: { launched: {}, leaderRefused: r.leaderRefused } });
  assert.deepEqual(again.notes, [], 'a refusal is logged once while its reason stands');
  assert.deepEqual(candidatesFor(unit('U1'), runners, { 'RUNNER-A': 0, 'RUNNER-B': 0, 'RUNNER-L': 9 }), ['RUNNER-A', 'RUNNER-B']);
  assert.deepEqual(candidatesFor(unit('U1'), runners, {}, { U1: 'RUNNER-L' }), []);
  assert.deepEqual(runnableBy([unit('U1'), unit('U2', { machineClass: 'GPU' })], { runners, loads, running: [], units: [], wantsOf: () => [] }), { 'RUNNER-A': 2, 'RUNNER-B': 1, 'RUNNER-L': 0 });
});

test('selection: launched, skipped and held units, units for the person\'s machine and units outside --only are passed over', async () => {
  const units = ['U1', 'U2', 'U3', 'U4', 'U5', 'U6'].map((id) => unit(id));
  units[4].machineClass = 'leader';
  const state = { launched: { U1: { name: 'u1', host: 'RUNNER-A' } }, skip: ['U2'], hold: ['U3'] };
  const r = await choose(units, { state });
  assert.deepEqual(r.picks.map((p) => p.unit.id), ['U4', 'U6']);
  const only = await choose(units, { only: ['U6'] });
  assert.deepEqual(only.picks.map((p) => p.unit.id), ['U6']);
});

test('selection: a unit colliding with a running or an already picked unit waits', async () => {
  const units = [unit('U1', { files: ['src/a.mjs'] }), unit('U2', { files: ['src/a.mjs'] }), unit('U3', { files: ['src/b.mjs'] })];
  const r = await choose(units);
  assert.deepEqual(r.picks.map((p) => p.unit.id), ['U1', 'U3']);
  const running = await choose([unit('U7', { files: ['src/b.mjs'] }), ...units.slice(2)], { running: ['U7'], state: { launched: { U7: { name: 'u7' } } } });
  assert.deepEqual(running.picks.map((p) => p.unit.id), []);
});

test('checkout: a unit whose repository has no checkout is noted once and kept out of the waiting count', async () => {
  const units = [unit('U1', { base: 'elsewhere@main' }), unit('U2')];
  const r = await choose(units, { hasCheckout: (repo) => repo === 'project' });
  assert.deepEqual(r.noCheckout, ['U1']);
  assert.deepEqual(r.notes, ['skip U1: repository elsewhere has no checkout in the workspace']);
  const again = await choose(units, { hasCheckout: (repo) => repo === 'project', state: { launched: {}, noCheckout: ['U1'] } });
  assert.deepEqual(again.notes, []);
  assert.equal(waitingUnits(units, { launched: {}, noCheckout: ['U1'] }).length, 1);
  const restored = await choose(units, { state: { launched: {}, noCheckout: again.noCheckout } });
  assert.deepEqual(restored.noCheckout, [], 'the earlier miss does not hide a unit once its checkout exists');
  assert.equal(waitingUnits(units, { launched: {}, noCheckout: restored.noCheckout }).length, 2);
});

test('commit: every pick starts from the commit its repository resolves now, and a unit whose base resolves to none keeps its slot free', async () => {
  const r = await choose([unit('U1'), unit('U2')], { commitOf: async (repo, ref) => (ref === 'origin/main' ? null : 'b'.repeat(40)), loads: { 'RUNNER-A': load(5), 'RUNNER-B': load(6) } });
  assert.deepEqual(r.picks, []);
  assert.deepEqual(r.free, { 'RUNNER-A': 1, 'RUNNER-B': 0 });
  assert.match(r.notes[0], /^launch REFUSED U1: its base project@origin\/main resolves to no commit in project, even after fetching origin and the commit by its id; fix the base or retry the unit$/);
});

test('skill preflight: a runner whose sessions lack a skill the prompt names does not take the unit, and the hold is noted once', async () => {
  const wantsOf = (u) => (u.id === 'U1' ? ['rare-skill'] : []);
  const loads = { 'RUNNER-A': load(0, { skills: new Set(['rare-skill']) }), 'RUNNER-B': load(0, { skills: new Set() }) };
  const placed = await choose([unit('U1')], { wantsOf, loads: { ...loads, 'RUNNER-A': load(5, { skills: new Set(['rare-skill']) }) } });
  assert.deepEqual(placed.picks.map((p) => p.runner), ['RUNNER-A'], 'the runner with the skill takes it even with fewer free slots');
  const held = await choose([unit('U1'), unit('U2')], { wantsOf, loads: { 'RUNNER-A': load(6, { skills: new Set(['rare-skill']) }), 'RUNNER-B': load(0, { skills: new Set() }) } });
  assert.deepEqual(held.picks.map((p) => p.unit.id), ['U2']);
  assert.deepEqual(held.skillHeld, { U1: 'RUNNER-B lacks rare-skill' });
  assert.deepEqual(held.notes, ['skill preflight held U1: RUNNER-B lacks rare-skill']);
  const quiet = await choose([unit('U1')], { wantsOf, loads: { 'RUNNER-A': load(6), 'RUNNER-B': load(0, { skills: new Set() }) }, state: { launched: {}, skillHeld: { U1: 'RUNNER-B lacks rare-skill' } } });
  assert.deepEqual(quiet.notes, []);
  const freed = await choose([unit('U1')], { wantsOf, loads, state: { launched: {}, skillHeld: { U1: 'RUNNER-B lacks rare-skill' } } });
  assert.deepEqual(freed.skillHeld, {});
});

test('runnable by runner: each runner counts the waiting units it could start once it had a slot', () => {
  const units = [unit('U1'), unit('U2', { machineClass: 'GPU' }), unit('U3', { files: ['src/U9.mjs'] }), unit('U9')];
  const loads = { 'RUNNER-A': load(6), 'RUNNER-B': load(6, { skills: new Set() }) };
  const counts = runnableBy(units.slice(0, 3), { runners: RUNNERS, loads, running: ['U9'], units, wantsOf: (u) => (u.id === 'U1' ? ['known-skill'] : []) });
  assert.deepEqual(counts, { 'RUNNER-A': 2, 'RUNNER-B': 0 });
});

test('prompt: a retry\'s branch follows its run name, the person\'s replacements apply and their notes are appended', () => {
  const text = 'Commit on fleet/u1 with --signoff; then stop.';
  const out = promptText(text, { unit: unit('U1'), runName: 'u1-r2', replace: [['with --signoff;', 'without --signoff;']], notes: ['Note one.', 'Note two.'] });
  assert.equal(out, 'Commit on fleet/u1-r2 without --signoff; then stop.\nNote one.\nNote two.\n');
  assert.equal(promptText('plain', { unit: unit('U1'), runName: 'u1' }), 'plain');
});

function world(t) {
  const base = mkdtempSync(path.join(os.tmpdir(), 'agenv-queue-test-'));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const home = path.join(base, 'home');
  const skills = path.join(home, '.agents', 'skills');
  mkdirSync(path.join(skills, 'model-ladder', 'scripts'), { recursive: true });
  mkdirSync(path.join(skills, 'modelchk'), { recursive: true });
  mkdirSync(path.join(home, '.omo'), { recursive: true });
  mkdirSync(path.join(home, '.opencodex'), { recursive: true });
  writeFileSync(path.join(skills, 'model-ladder', 'scripts', 'ladder.mjs'), 'process.exit(0);\n');
  writeFileSync(path.join(skills, 'modelchk', 'SKILL.md'), '# modelchk\n');
  writeFileSync(path.join(home, '.omo', 'omo.jsonc'), '// invented\n' + JSON.stringify({ '[codex]': { agents: { 'lazycodex-worker-low': { model: 'claude-sonnet-9-9', reasoning: 'low' }, 'lazycodex-worker-medium': { model: 'claude-opus-9-9', reasoning: 'medium' }, 'lazycodex-worker-high': { model: 'claude-opus-9-9', reasoning: 'high' } } } }));
  writeFileSync(path.join(home, '.opencodex', 'config.json'), JSON.stringify({ modelDiscovery: { knownModels: { route: { ids: ['claude-fable-9-1', 'claude-fable-9-2', 'gpt-6.2-astra', 'xai/grok-4.7'] } } } }));
  const workspace = path.join(base, 'work');
  mkdirSync(path.join(workspace, 'project', '.git'), { recursive: true });
  mkdirSync(path.join(workspace, 'prompts'), { recursive: true });
  const queueDir = path.join(base, 'queue');
  mkdirSync(queueDir);
  const queueFile = path.join(queueDir, 'QUEUE.json');
  const fleetFile = path.join(base, 'fleet.json');
  const shareFile = path.join(base, 'shares.json'), sample = new Date().toISOString(), reset = Date.now() + 3600000;
  writeFileSync(shareFile, JSON.stringify({ hist: [{ at: sample }], last: { example: { at: sample, weekly: 20, pace: { ready: true, days: 1, opening: 20, fable: 20, reset, until: reset } } } }));
  writeFileSync(fleetFile, JSON.stringify({ runners: RUNNERS, runnerRoot: 'C:/runner', workspace, agentCli: 'agents/cli/agent.exe', routes: { claude: 'http://127.0.0.1:9', gpt: 'http://127.0.0.1:8' }, models: { claudeLaunchPoints: 20, shareFile }, promptNotes: ['Launcher note.'] }));
  const units = (list) => { for (const u of list) writeFileSync(path.join(workspace, u.prompt), 'Do ' + u.id + '.\n'); writeFileSync(queueFile, JSON.stringify({ units: list })); };
  const calls = { started: [], fetched: [] };
  const io = (more = {}) => ({
    readLoads: async () => ({ 'RUNNER-A': load(5), 'RUNNER-B': load(6) }),
    roster: () => ({ names: new Set(), spaces: new Set() }),
    sessionStatus: async (fleet, runner, name) => name + ' | done exit 0, 3 turns, 9 s',
    doneSessions: async () => [],
    fetchEnded: async (fleet, runner, name) => { calls.fetched.push(name); return { fetch: 'git fetch x refs/heads/fleet/' + name, tip: 'c'.repeat(40), last: 'DONE ' + name }; },
    gatherInputs: async (fleet, u) => ({ dir: path.join(base, 'inputs', u.name), bytes: 0, skipped: 0, shared: [] }),
    ensureShared: async () => { throw new Error('no shared input expected'); },
    startSession: async (fleet, runner, opts) => { calls.started.push({ runner: runner.id, ...opts }); return { ok: true, message: 'started' }; },
    git: async () => 'd'.repeat(40) + '\n',
    ...more,
  });
  return { base, home, workspace, queueFile, fleetFile, units, io, calls, fleet: () => readFleet(fleetFile, { queueFile, home }) };
}

test('drain: a pass reports zero seats, leaves the live session alone, and resumes placement when the fleet flag clears', async (t) => {
  const w = world(t);
  w.units([unit('U0'), unit('U1'), unit('U2', { startNow: 'start on MACHINE-A' }), unit('U3', { machineClass: 'GPU' })]);
  const settings = JSON.parse(readFileSync(w.fleetFile, 'utf8'));
  settings.runners[0].drain = { by: 'maintenance', since: '2026-01-01T00:00:00Z', reason: 'update window' };
  writeFileSync(w.fleetFile, JSON.stringify(settings));
  const fleet = w.fleet();
  const live = { name: 'u0', host: 'RUNNER-A', model: 'opus', minutes: 30 };
  writeFileSync(fleet.state, JSON.stringify({ launched: { U0: live } }));
  const loads = { 'RUNNER-A': load(1, { names: ['u0'] }), 'RUNNER-B': load(3) };
  const pass = (fleet, only) => fillPass({ fleet, queueFile: w.queueFile, options: { cap: '4', place: 'U1=RUNNER-A', only }, io: w.io({ readLoads: async () => loads }) });

  const drained = await pass(fleet);
  assert.deepEqual(w.calls.started.map((s) => [s.name, s.runner]), [['u2', 'RUNNER-B']]);
  assert.deepEqual(drained.free, { 'RUNNER-A': 0, 'RUNNER-B': 0 });
  assert.deepEqual(drained.running, ['U0']);
  assert.deepEqual(w.calls.fetched, []);
  const state = JSON.parse(readFileSync(fleet.state, 'utf8'));
  assert.deepEqual(state.launched.U0, live);
  assert.deepEqual(state.lastPass.waitingFor, { 'RUNNER-A': 0, 'RUNNER-B': 0 });
  assert.match(readFileSync(fleet.log, 'utf8'), /pass: .*RUNNER-A drain\b[^\n]*u0/);

  delete settings.runners[0].drain;
  writeFileSync(w.fleetFile, JSON.stringify(settings));
  loads['RUNNER-B'] = load(4, { names: ['u2'] });
  const resumed = await pass(w.fleet(), 'U1');
  assert.deepEqual(resumed.free, { 'RUNNER-A': 2, 'RUNNER-B': 0 });
  assert.deepEqual(w.calls.started.map((s) => [s.name, s.runner]), [['u2', 'RUNNER-B'], ['u1', 'RUNNER-A']]);
});

test('dispatch check: the command gets the unit\'s values, drops a flag whose placeholder is empty, and its exit decides', async (t) => {
  const w = world(t);
  const check = path.join(w.base, 'check.mjs');
  // exit 0 with a block for P1, 1 with faults for P2, 2 with a message for anything else; every call's arguments are kept.
  writeFileSync(check, "import fs from 'node:fs'; const a = process.argv.slice(2); fs.appendFileSync(process.argv[1] + '.calls', JSON.stringify(a) + '\\n'); if (a[0].endsWith('P1')) { console.log(JSON.stringify({ block: 'B for ' + a[0], faults: [] })); process.exit(0); } if (a[0].endsWith('P2')) { console.log(JSON.stringify({ faults: ['shares x/y with P9', 'no capture of PROMPT-1'] })); process.exit(1); } console.error('no open entry answers to ' + a[0]); process.exit(2);\n");
  const fleet = { ...w.fleet(), preflight: { command: ['node', check, '{ledgerEntry}', '{workspace}/{repository}', '--surface', '{files}', '--json'] } };
  assert.deepEqual(await runPreflight(fleet, unit('U1', { ledgerEntry: 'project TODO.a.local.md P1', files: ['src/a.ts', 'src/b.ts'] })), { ok: true, block: 'B for project TODO.a.local.md P1' });
  assert.deepEqual(await runPreflight(fleet, unit('U2', { ledgerEntry: 'project TODO.a.local.md P2', files: ['the copy'] })), { ok: false, exit: 1, why: 'exit 1, shares x/y with P9; no capture of PROMPT-1' });
  assert.deepEqual(await runPreflight(fleet, unit('U3', { ledgerEntry: 'project lines 3' })), { ok: false, exit: 2, why: 'exit 2, no open entry answers to project lines 3' });
  const calls = readFileSync(check + '.calls', 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  assert.deepEqual(calls[0], ['project TODO.a.local.md P1', w.workspace + '/project', '--surface', 'src/a.ts, src/b.ts', '--json']);
  assert.deepEqual(calls[1], ['project TODO.a.local.md P2', w.workspace + '/project', '--json'], 'no path, so no --surface');
  writeFileSync(w.fleetFile, JSON.stringify({ runners: RUNNERS, runnerRoot: 'C:/runner', workspace: w.workspace, agentCli: 'a/b.exe', routes: { claude: 'x' }, preflight: { command: ['brief.mjs'] } }));
  assert.throws(() => w.fleet(), /preflight\.command/);
});

test('dispatch check: each further check runs after the command passes, reads the unit\'s prompt file as {prompt}, and its exit holds the unit', async (t) => {
  // The founder's asset route rule (2026-12-04 09:33): a prompt that makes a company asset names a module route, or it waits.
  const w = world(t);
  const check = path.join(w.base, 'brief.mjs');
  writeFileSync(check, "console.log(JSON.stringify({ block: 'B', faults: [] }));\n");
  const route = path.join(w.base, 'assetroute.mjs');
  writeFileSync(route, "import fs from 'node:fs'; const t = fs.readFileSync(process.argv[2], 'utf8'); if (/Ping/.test(t) && !/gfxgen/.test(t)) { console.log('asset route: Ping poses with no module route'); process.exit(1); }\n");
  writeFileSync(path.join(w.workspace, 'prompts', 'U1.md'), 'Draw Ping\'s eight poses for the landing hero.\n');
  writeFileSync(path.join(w.workspace, 'prompts', 'U2.md'), 'Draw Ping\'s eight poses for the landing hero. Write each call through gfxgen:imagegen-sdd.\n');
  const fleet = { ...w.fleet(), preflight: { command: ['node', check, '{ledgerEntry}'], also: [['node', route, '{prompt}']] } };
  assert.deepEqual(await runPreflight(fleet, unit('U1', { ledgerEntry: 'project lines 1' })), { ok: false, exit: 1, why: 'exit 1, asset route: Ping poses with no module route' });
  assert.deepEqual(await runPreflight(fleet, unit('U2', { ledgerEntry: 'project lines 2' })), { ok: true, block: 'B' });
  writeFileSync(w.fleetFile, JSON.stringify({ runners: RUNNERS, runnerRoot: 'C:/runner', workspace: w.workspace, agentCli: 'a/b.exe', routes: { claude: 'x' }, preflight: { command: ['node', check], also: [['assetroute.mjs']] } }));
  assert.throws(() => w.fleet(), /preflight\.also/);
});

test('cut session: a folder of the unit\'s name with no record here and no live wrapper is kept, and the unit runs next under a retry name', async (t) => {
  const w = world(t);
  w.units([unit('U1')]);
  const fleet = w.fleet();
  const first = await fillPass({ fleet, queueFile: w.queueFile, io: w.io({ startSession: async (f, runner, opts) => { w.calls.started.push(opts.name); return { ok: false, exists: 'cut', message: 'a session named u1 already exists on RUNNER-A, no wrapper running' }; } }) });
  assert.deepEqual(first.launched, []);
  const state = JSON.parse(readFileSync(fleet.state, 'utf8'));
  assert.deepEqual([state.retry, state.launched], [{ U1: 1 }, {}]);
  assert.match(readFileSync(fleet.log, 'utf8'), /cut session u1 on RUNNER-A \(its folder has no record here and no live wrapper, kept\): U1 runs next as u1-r1/);
  await fillPass({ fleet, queueFile: w.queueFile, io: w.io() });
  assert.equal(JSON.parse(readFileSync(fleet.state, 'utf8')).launched.U1.name, 'u1-r1');
  assert.deepEqual(w.calls.started.slice(-1).map((c) => c.name), ['u1-r1']);
});

test('live session: a running session of the unit\'s name that the state never recorded is adopted, not started again', async (t) => {
  const w = world(t);
  w.units([unit('U1')]);
  const fleet = w.fleet();
  await fillPass({ fleet, queueFile: w.queueFile, io: w.io({ startSession: async () => ({ ok: false, exists: 'live', message: 'a session named u1 already exists on RUNNER-A, its wrapper running' }) }) });
  const state = JSON.parse(readFileSync(fleet.state, 'utf8'));
  assert.deepEqual([state.launched.U1.name, state.launched.U1.host, state.launched.U1.adopted, state.retry], ['u1', 'RUNNER-A', true, {}]);
  assert.match(readFileSync(fleet.log, 'utf8'), /adopted U1 u1 on RUNNER-A: a live session of that name that this state had not recorded/);
});

test('shadow pass: it reads the runners without lowering any priority', async (t) => {
  const w = world(t);
  w.units([unit('U1')]);
  const asked = [];
  const io = w.io({ readLoads: async (fleet, opts) => { asked.push(opts); return { 'RUNNER-A': load(5), 'RUNNER-B': load(6) }; } });
  await fillPass({ fleet: w.fleet(), queueFile: w.queueFile, shadow: true, io });
  await fillPass({ fleet: w.fleet(), queueFile: w.queueFile, io });
  assert.deepEqual(asked, [{ lower: false }, { lower: true }]);
});

// A session started on a runner by hand ran DONE there, and nobody fetched it because nothing recorded the launch.
test('results: a finished session no launch here recorded and nobody fetched is brought home once and raised as an alert', async (t) => {
  const w = world(t);
  w.units([unit('U1')]);
  writeFileSync(w.fleetFile, JSON.stringify({ runners: RUNNERS, runnerRoot: 'C:/runner', workspace: w.workspace, agentCli: 'agents/cli/agent.exe', routes: { claude: 'x' }, sweep: { skip: ['^nightly-'] } }));
  const fleet = w.fleet();
  mkdirSync(path.join(fleet.resultsDir, 'fetched-before', 'out'), { recursive: true });
  writeFileSync(fleet.state, JSON.stringify({ launched: { U0: { name: 'u0', host: 'RUNNER-A', ended: 'earlier' } } }));
  const now = Date.now();
  const done = { 'RUNNER-A': [{ name: 'u0', doneAt: now - 60000 }, { name: 'nightly-0130', doneAt: now - 60000 }, { name: 'fetched-before', doneAt: now - 60000 }, { name: 'last-week', doneAt: now - 8 * 86400000 }], 'RUNNER-B': [{ name: 'hand-launch-0102', doneAt: now - 1800000 }] };
  const io = w.io({ doneSessions: async (f, runner) => done[runner.id], readLoads: async () => ({ 'RUNNER-A': load(6), 'RUNNER-B': load(6) }) });
  const lines = [];
  await fillPass({ fleet, queueFile: w.queueFile, shadow: true, io, onLine: (l) => lines.push(l) });
  assert.ok(lines.some((l) => /shadow would fetch result hand-launch-0102 on RUNNER-B$/.test(l)), lines.join('\n'));
  assert.deepEqual(w.calls.fetched, [], 'a shadow pass fetches nothing');
  await fillPass({ fleet, queueFile: w.queueFile, io });
  assert.deepEqual(w.calls.fetched, ['hand-launch-0102'], 'the queue\'s own unit, another pipeline\'s session, a result already here and an old one are left alone');
  const found = JSON.parse(readFileSync(fleet.state, 'utf8')).found['hand-launch-0102'];
  assert.deepEqual([found.host, found.last, found.tip], ['RUNNER-B', 'DONE hand-launch-0102', 'c'.repeat(40)]);
  const alert = readFileSync(fleet.alertFile, 'utf8');
  assert.match(alert, /^- \S+ \S+ found result hand-launch-0102 on RUNNER-B, done \S+ \S+, that nobody brought home: DONE hand-launch-0102 \| git fetch x refs\/heads\/fleet\/hand-launch-0102 \(tip c{40}\)$/m);
  assert.equal(fleet.alertFile, path.join(path.dirname(fleet.state), 'queue-alerts.md'));
  await fillPass({ fleet, queueFile: w.queueFile, io });
  assert.deepEqual(w.calls.fetched, ['hand-launch-0102'], 'a result found once is not fetched again');
});

test('pass: a dispatch-held unit stays in the global backlog but counts for its runner only after the check passes', async (t) => {
  const w = world(t);
  w.units([unit('U1'), unit('U2')]);
  const fleet = { ...w.fleet(), preflight: { command: ['node'] } };
  let full = false, passes = false;
  const io = w.io({
    readLoads: async () => ({ 'RUNNER-A': load(full ? 6 : 5), 'RUNNER-B': load(6) }),
    preflight: async () => passes ? { ok: true } : { ok: false, why: 'exit 1, missing link' },
    startSession: async () => ({ ok: false, message: 'runner refused the start' }),
  });
  const pass = async () => {
    await fillPass({ fleet, queueFile: w.queueFile, io, options: { place: 'U1=RUNNER-A,U2=RUNNER-B' } });
    return JSON.parse(readFileSync(fleet.state, 'utf8'));
  };

  const held = await pass();
  assert.equal(held.preflightHeld.U1, 'exit 1, missing link');
  assert.equal(held.lastPass.waiting, 2);
  assert.deepEqual(held.lastPass.waitingFor, { 'RUNNER-A': 0, 'RUNNER-B': 1 });

  full = true;
  assert.deepEqual((await pass()).lastPass.waitingFor, { 'RUNNER-A': 0, 'RUNNER-B': 1 }, 'no slot to recheck does not clear the hold');

  full = false;
  passes = true;
  const cleared = await pass();
  assert.deepEqual(cleared.preflightHeld, {});
  assert.equal(cleared.lastPass.waiting, 2, 'the failed start leaves the newly eligible unit waiting');
  assert.deepEqual(cleared.lastPass.waitingFor, { 'RUNNER-A': 1, 'RUNNER-B': 1 });
});

test('wait alerts: consecutive holds survive restarts, show in the pass line, and clear on start or removal', async (t) => {
  const w = world(t);
  const entry = 'project TODO.rows.local.md P1-01';
  const live = unit('U0', { ledgerEntry: entry });
  const ledger = unit('U1', { ledgerEntry: entry });
  const skill = unit('U2');
  const dispatch = unit('U3');
  w.units([live, ledger, dispatch, skill]);
  writeFileSync(path.join(w.workspace, skill.prompt), 'Use $rare-skill.\n');
  const fleet = { ...w.fleet(), preflight: { command: ['node'] } };
  const disk = () => JSON.parse(readFileSync(fleet.state, 'utf8'));
  const resultAlert = '- 2026-01-01 00:00:00 found result by-hand on RUNNER-A\n';
  const alerts = () => readFileSync(fleet.alertFile, 'utf8');
  writeFileSync(fleet.alertFile, resultAlert);
  writeFileSync(fleet.state, JSON.stringify({ launched: { U0: { name: 'u0', host: 'RUNNER-A' } } }));
  let full = false, hasSkill = false;
  let dispatchReason = 'exit 1, missing link';
  const io = w.io({
    readLoads: async () => ({ 'RUNNER-A': load(full ? 6 : 5, { names: ['u0'], skills: new Set(hasSkill ? ['rare-skill'] : []) }), 'RUNNER-B': load(6) }),
    roster: () => ({ names: new Set(['rare-skill']), spaces: new Set() }),
    preflight: async (f, u) => u.id === 'U3' ? { ok: false, why: dispatchReason } : { ok: true },
  });
  const pass = (more = {}) => fillPass({ fleet, queueFile: w.queueFile, io, ...more });
  for (let i = 0; i < 4; i += 1) await pass();
  assert.deepEqual(Object.fromEntries(Object.entries(disk().waits ?? {}).map(([id, wait]) => [id, wait.passes])), { U1: 4, U2: 4, U3: 4 });
  assert.equal(alerts(), resultAlert, 'ordinary holds do not alert before five live passes');
  const before = readFileSync(fleet.state, 'utf8');
  await pass({ shadow: true });
  assert.deepEqual(await pass({ staleCheck: async () => true }), { stale: true });
  assert.equal(readFileSync(fleet.state, 'utf8'), before, 'neither a shadow nor a discarded plan advances a streak');
  assert.equal(alerts(), resultAlert);
  dispatchReason = 'exit 1, another missing link';
  await pass();
  assert.match(alerts(), /U1.*5 consecutive passes.*ledger entry.*U0/);
  assert.match(alerts(), /U2.*5 consecutive passes.*RUNNER-A lacks rare-skill/);
  assert.match(alerts(), /U3.*5 consecutive passes.*dispatch check.*another missing link/);
  assert.match(readFileSync(fleet.log, 'utf8').trimEnd().split('\n').at(-1), /pass done:.*queue wait alerts: U1,U3,U2/);

  full = true;
  await pass();
  assert.equal(disk().waits.U3.passes, 0, 'without a slot the dispatch check was not observed');
  assert.match(alerts(), /U3.*not observed this pass.*another missing link/);
  full = false;
  hasSkill = true;
  const failed = await pass({ io: { ...io, startSession: async () => ({ ok: false, message: 'runner refused the start' }) } });
  assert.deepEqual(failed.launched, []);
  assert.match(alerts(), /U2.*not observed this pass/, 'being picked does not clear the alert');
  assert.match(alerts(), /U3.*1 consecutive pass.*another missing link/);
  w.units([live, dispatch, skill]);
  assert.deepEqual((await pass()).launched, ['U2']);
  assert.deepEqual(Object.keys(disk().waits), ['U3']);
  assert.doesNotMatch(alerts(), /U[12]/);
  assert.ok(alerts().startsWith(resultAlert), 'swept results are left alone');
  w.units([live, skill]);
  await pass();
  assert.deepEqual(disk().waits, {});
  assert.equal(alerts(), resultAlert);
});

test('wait alerts: the next pass clears skipped units but keeps held units', async (t) => {
  const w = world(t);
  w.units([unit('U1'), unit('U2')]);
  const fleet = { ...w.fleet(), preflight: { command: ['node'] } };
  const io = w.io({ preflight: async () => ({ ok: false, exit: 2, why: 'exit 2, missing entry' }) });
  const pass = () => fillPass({ fleet, queueFile: w.queueFile, io });
  const disk = () => JSON.parse(readFileSync(fleet.state, 'utf8'));
  const lastLine = () => readFileSync(fleet.log, 'utf8').trimEnd().split('\n').at(-1);
  await pass();
  assert.match(lastLine(), /queue wait alerts: U1,U2$/);
  const state = disk();
  writeFileSync(fleet.state, JSON.stringify({ ...state, skip: ['U1'], hold: ['U2'] }));

  await pass();
  const alerts = readFileSync(fleet.alertFile, 'utf8');
  assert.doesNotMatch(alerts, /^- Queue wait U1\b/m);
  assert.match(alerts, /^- Queue wait U2 .*missing entry$/m);
  assert.match(lastLine(), /queue wait alerts: U2$/);
  assert.deepEqual(disk().waits, { U2: { ...state.waits.U2, passes: 0 } });
});

test('wait alerts: exit 2 from a further dispatch check immediately names the queue row fault', async (t) => {
  const w = world(t);
  const row = unit('U1');
  w.units([row]);
  const prompt = path.join(w.workspace, row.prompt);
  rmSync(prompt);
  const check = path.join(w.base, 'check.mjs');
  const route = path.join(w.base, 'route.mjs');
  writeFileSync(check, 'process.exit(0);\n');
  writeFileSync(route, "import { existsSync } from 'node:fs'; if (!existsSync(process.argv[2])) { console.error('usage: route needs an existing prompt'); process.exit(2); }\n");
  const fleet = { ...w.fleet(), preflight: { command: ['node', check], also: [['node', route, '{prompt}']] } };
  const pass = () => fillPass({ fleet, queueFile: w.queueFile, io: w.io() });
  assert.deepEqual((await pass()).launched, []);
  assert.ok(existsSync(fleet.alertFile), 'a confirmed queue row fault should not wait for more passes');
  assert.match(readFileSync(fleet.alertFile, 'utf8'), /U1.*queue row fault.*exit 2.*route needs an existing prompt/);
  assert.match(readFileSync(fleet.log, 'utf8').trimEnd().split('\n').at(-1), /pass done:.*queue wait alerts: U1/);
  writeFileSync(prompt, 'Do U1.\n');
  assert.deepEqual((await pass()).launched, ['U1']);
  assert.equal(readFileSync(fleet.alertFile, 'utf8'), '');
});

test('settings: the fleet file must name runners, the runner folder, the workspace, the agent CLI and a model route; the rest has defaults', (t) => {
  const w = world(t);
  const fleet = w.fleet();
  assert.equal(fleet.state, path.join(path.dirname(w.queueFile), 'queue-state.json'));
  assert.equal(fleet.log, path.join(path.dirname(w.queueFile), 'queue-launch.log'));
  assert.equal(fleet.agentCli, 'C:/runner/agents/cli/agent.exe');
  assert.deepEqual([fleet.cap, fleet.minFreeGB, fleet.inputsRoot], [6, 3, w.workspace]);
  assert.deepEqual(fleet.runners.map((r) => [r.id, r.cap, r.minFreeGB, r.priority, r.avoidVisual]), [['RUNNER-A', 6, 3, null, false], ['RUNNER-B', 6, 3, null, false]]);
  const register = path.join(w.base, 'machines.json');
  writeFileSync(register, JSON.stringify({ machines: [{ id: 'b', host: 'machine-b', sessionCap: 5, reserveFreeGB: 16, sessionPriority: 'BelowNormal', avoidVisual: true }] }));
  writeFileSync(w.fleetFile, JSON.stringify({ runners: RUNNERS, runnerRoot: 'C:/runner', workspace: w.workspace, agentCli: 'agents/cli/agent.exe', routes: { claude: 'x' }, register }));
  assert.deepEqual(w.fleet().runners.map((r) => [r.id, r.cap, r.minFreeGB, r.priority, r.avoidVisual]), [['RUNNER-A', 6, 3, null, false], ['RUNNER-B', 5, 16, 'BelowNormal', true]]);
  writeFileSync(w.fleetFile, JSON.stringify({ runners: RUNNERS, runnerRoot: 'C:/runner', workspace: w.workspace, routes: { claude: 'x' } }));
  assert.throws(() => w.fleet(), /need agentCli/);
});

test('shadow pass: picks what a pass would launch and launches, writes and fetches nothing', async (t) => {
  const w = world(t);
  w.units([unit('U1'), unit('U2')]);
  const fleet = w.fleet();
  writeFileSync(fleet.state, JSON.stringify({ launched: { U0: { name: 'u0', host: 'RUNNER-A', model: 'opus' } }, skip: [], hold: [] }));
  const before = readFileSync(fleet.state, 'utf8');
  const lines = [];
  const r = await fillPass({ fleet, queueFile: w.queueFile, shadow: true, io: w.io(), onLine: (l) => lines.push(l) });
  assert.deepEqual(r.picks, [{ id: 'U1', runner: 'RUNNER-A' }]);
  assert.equal(readFileSync(fleet.state, 'utf8'), before);
  assert.equal(existsSync(fleet.log), false);
  assert.deepEqual([w.calls.started, w.calls.fetched], [[], []]);
  assert.ok(lines.some((l) => /shadow would launch U1 u1 on RUNNER-A$/.test(l)), lines.join('\n'));
});

test('a second creative unit waits without taking the slot a source tidy can use; shadow never reserves', async t => {
  const w = world(t), fleet = w.fleet();
  w.units([unit('One', { kind: 'brand-copy' }), unit('Two', { kind: 'creative-design' }), unit('Three', { title: 'Tidy existing sources', files: ['docs/sources.md'] })]);
  const ledger = fleet.models.shareFile + '.dispatch.json';
  const io = w.io({ readLoads: async () => ({ 'RUNNER-A': load(4), 'RUNNER-B': load(6) }) });
  const start = io.startSession;
  io.startSession = async (f, runner, opts) => {
    if (opts.name === 'one') assert.equal(JSON.parse(readFileSync(ledger, 'utf8'))[0].points, 20);
    return start(f, runner, opts);
  };
  const ctx = { fleet, queueFile: w.queueFile, io };
  const shadow = await fillPass({ ...ctx, shadow: true });
  assert.deepEqual(shadow.picks.map(p => p.id), ['One', 'Three']);
  assert.equal(existsSync(ledger), false);
  const live = await fillPass(ctx);
  assert.deepEqual(live.launched, ['One', 'Three']);
  assert.equal(w.calls.started[1].model, 'xai/grok-4.7');
  assert.equal(JSON.parse(readFileSync(ledger, 'utf8')).length, 1);
  const { waiting, waitingFor } = JSON.parse(readFileSync(fleet.state, 'utf8')).lastPass;
  assert.equal(waiting, 1);
  assert.deepEqual(waitingFor, { 'RUNNER-A': 0, 'RUNNER-B': 0 });
  assert.match(readFileSync(fleet.log, 'utf8'), /kind source-tidy \(inferred:title\)/);
});

test('shadow dispatch restricts automatic picks on a fresh empty-week observation but keeps the eligible row pin', async t => {
  const w = world(t), fleet = w.fleet(), now = Date.now();
  w.units([unit('U1', { kind: 'bug-fix' }), unit('U2', { kind: 'bug-fix', model: 'gpt-6.2-astra' }), unit('U3', { kind: 'source-tidy' })]);
  const io = w.io({ readLoads: async () => ({ 'RUNNER-A': load(3), 'RUNNER-B': load(6) }) });
  const ctx = { fleet, queueFile: w.queueFile, io, shadow: true };
  const observation = at => writeFileSync(fleet.models.shareFile, JSON.stringify({ hist: [{ at: new Date(at).toISOString(), drainedUntil: now + 3_600_000 }] }));
  observation(now);
  assert.deepEqual((await fillPass(ctx)).picks.map(p => p.id), ['U2', 'U3']);
  observation(now - 31 * 60_000);
  assert.deepEqual((await fillPass(ctx)).picks.map(p => p.id), ['U1', 'U2', 'U3']);
});

test('pass: an ended unit is fetched and recorded, and each pick launches with its model and the launch is kept', async (t) => {
  const w = world(t);
  w.units([unit('U1'), unit('U2', { files: ['README.md'], kind: 'creative-design', visual: true })]);
  const fleet = w.fleet();
  writeFileSync(fleet.state, JSON.stringify({ launched: { U0: { name: 'u0', host: 'RUNNER-A', model: 'opus' } }, skip: [], hold: [] }));
  const io = w.io({ readLoads: async () => ({ 'RUNNER-A': load(4), 'RUNNER-B': load(6) }), sessionStatus: async (f, r, name) => name + ' | done exit 0, 3 turns, 9 s' });
  const r = await fillPass({ fleet, queueFile: w.queueFile, io });
  const state = JSON.parse(readFileSync(fleet.state, 'utf8'));
  assert.equal(state.launched.U0.tip, 'c'.repeat(40));
  assert.match(state.launched.U0.ended, /^\d{4}-\d\d-\d\d \d\d:\d\d:\d\d$/);
  assert.deepEqual(r.launched, ['U1', 'U2']);
  assert.deepEqual(w.calls.started.map((c) => [c.runner, c.name, c.model, c.mode, c.branch, c.sha]), [['RUNNER-A', 'u1', 'gpt-6.2-astra', 'write', 'fleet/u1', 'd'.repeat(40)], ['RUNNER-A', 'u2', 'claude-fable-9-2', 'write', 'fleet/u2', 'd'.repeat(40)]]);
  assert.equal(w.calls.started[1].effort, 'high');
  assert.equal(readFileSync(w.calls.started[0].promptFile, 'utf8'), 'Do U1.\n\nLauncher note.\n');
  assert.deepEqual(state.launched.U1, { ...state.launched.U1, name: 'u1', host: 'RUNNER-A', kind: 'engineering', model: 'gpt-6.2-astra', minutes: 30 });
  assert.deepEqual(state.lastPass.launched, ['U1', 'U2']);
  assert.deepEqual([state.lastPass.waiting, state.lastPass.free], [0, { 'RUNNER-A': 0, 'RUNNER-B': 0 }]);
  const log = readFileSync(fleet.log, 'utf8');
  assert.match(log, /ended U0 u0 on RUNNER-A: DONE u0 \| git fetch x refs\/heads\/fleet\/u0 \(tip c{40}\)/);
  assert.match(log, /pick U2 -> claude-fable-9-2 high: .*kind creative-design \(explicit\).*Claude daily allowance/);
  assert.match(log, /launched U1 u1 on RUNNER-A \(gpt-6.2-astra, 30 min, inputs 0 MB, 0 left out\)/);
  assert.match(log, /pass done: launched U1,U2, 3 started so far, 0 waiting, free RUNNER-A 0 RUNNER-B 0/);
});

const pinned = (id, more) => unit(id, { model: 'gpt-6.2-astra', ...more });
const failure = (name, more) => ({ name, host: 'RUNNER-A', model: 'gpt-6.2-astra', ...more });

for (const [name, status, last] of [
  ['DONE with a 429', 'done exit 0, 3 turns, 9 s (done: STATUS.md ends with DONE)', 'DONE u0 after retrying API Error 429'],
  ['a single unattributed 429', 'done exit 1, 3 turns, 9 s', 'BLOCKED u0: API Error 429'],
]) {
  test('throttle: ' + name + ' leaves the pinned model launchable', async t => {
    const w = world(t), fleet = w.fleet();
    w.units([pinned('Next')]);
    writeFileSync(fleet.state, JSON.stringify({ launched: { U0: failure('u0') } }));
    const io = w.io({ sessionStatus: async () => 'u0 | ' + status, fetchEnded: async () => ({ last }) });

    assert.deepEqual((await fillPass({ fleet, queueFile: w.queueFile, io })).launched, ['Next']);
  });
}

for (const [gap, expected] of [[9, []], [10, ['Next']]]) {
  test('throttle: unidentified 429 ends ' + gap + ' minutes apart, observed in separate passes', async t => {
    const w = world(t), fleet = w.fleet(), at = Date.now();
    w.units([pinned('Next')]);
    writeFileSync(fleet.state, JSON.stringify({ launched: { U0: failure('u0'), U1: failure('u1') } }));
    const io = w.io({
      readLoads: async () => ({ 'RUNNER-A': load(6, { names: ['u1'] }), 'RUNNER-B': load(6) }),
      sessionStatus: async (f, r, name) => name + ' | done exit 1, 1 turns, 3 s',
      fetchEnded: async (f, r, name) => ({ last: 'BLOCKED ' + name + ': API Error 429', endRecord: { endedAt: new Date(name === 'u0' ? at - gap * 60_000 : at).toISOString() } }),
    });
    const ctx = { fleet, queueFile: w.queueFile, io };
    await fillPass(ctx);
    io.readLoads = w.io().readLoads;

    assert.deepEqual((await fillPass(ctx)).launched, expected);
    if (!expected.length) assert.deepEqual((await fillPass({ ...ctx, shadow: true })).picks, [], 'the hold survives reloading the state');
  });
}

test('throttle: a named 429 holds only the affected account, including after reading the state again', async t => {
  const w = world(t), fleet = w.fleet();
  w.units([pinned('Affected', { account: 'account-a' }), pinned('Healthy', { account: 'account-b' })]);
  writeFileSync(fleet.state, JSON.stringify({ launched: { U0: failure('u0') } }));
  const io = w.io({
    sessionStatus: async () => 'u0 | done exit 1, 1 turns, 3 s',
    fetchEnded: async () => ({ last: 'BLOCKED u0', endRecord: { error: 'API Error 429 account=account-a' } }),
  });
  const ctx = { fleet, queueFile: w.queueFile, io };

  assert.deepEqual((await fillPass(ctx)).launched, ['Healthy']);
  assert.deepEqual((await fillPass({ ...ctx, shadow: true })).picks, []);
});

for (const reason of ['billing exhausted', 'account hard-locked', 'account is blocked']) {
  test('throttle: ' + reason + ' holds a pinned model immediately if the account is unknown', async t => {
    const w = world(t), fleet = w.fleet();
    w.units([pinned('Next')]);
    writeFileSync(fleet.state, JSON.stringify({ launched: { U0: failure('u0') } }));
    const io = w.io({ sessionStatus: async () => 'u0 | done exit 1, 1 turns, 3 s', fetchEnded: async () => ({ last: 'BLOCKED u0: ' + reason }) });

    assert.deepEqual((await fillPass({ fleet, queueFile: w.queueFile, io })).launched, []);
  });
}

test('pass: a unit whose session start fails is not recorded and waits for the next pass', async (t) => {
  const w = world(t);
  w.units([unit('U1')]);
  const fleet = w.fleet();
  const r = await fillPass({ fleet, queueFile: w.queueFile, io: w.io({ startSession: async () => ({ ok: false, message: 'RUNNER-A cannot reach the model route' }) }) });
  assert.deepEqual(r.launched, []);
  const state = JSON.parse(readFileSync(fleet.state, 'utf8'));
  assert.deepEqual([state.launched, state.lastPass.waiting], [{}, 1]);
  assert.match(readFileSync(fleet.log, 'utf8'), /launch FAILED U1 u1 on RUNNER-A .*cannot reach the model route/);
});

test('watch: the state options apply at the first pass only, and passes repeat until stopped', async (t) => {
  const w = world(t);
  w.units([unit('U1')]);
  const fleet = w.fleet();
  writeFileSync(fleet.state, JSON.stringify({ launched: { U1: { name: 'u1', host: 'RUNNER-A', model: 'opus', ended: 'earlier' } } }));
  const stop = new AbortController();
  let passes = 0;
  const io = w.io({ readLoads: async () => { passes += 1; if (passes === 3) stop.abort(); return { 'RUNNER-A': load(6), 'RUNNER-B': load(6) }; } });
  await watchQueue({ fleet, queueFile: w.queueFile, options: { retry: 'U1' }, io }, { gapMs: 10, signal: stop.signal });
  assert.equal(passes, 3);
  assert.deepEqual(JSON.parse(readFileSync(fleet.state, 'utf8')).retry, { U1: 1 });
});

test('watch: the settings are read again before each pass, so a cap changed there holds from the next pass', async (t) => {
  const w = world(t);
  w.units([unit('U1'), unit('U2'), unit('U3')]);
  const caps = [];
  const stop = new AbortController();
  const io = w.io({ readLoads: async (fleet) => { caps.push(fleet.runners.map((r) => r.cap).join('/')); if (caps.length === 1) writeFileSync(w.fleetFile, JSON.stringify({ runners: RUNNERS.map((r) => ({ ...r, cap: 2 })), runnerRoot: 'C:/runner', workspace: w.workspace, agentCli: 'agents/cli/agent.exe', routes: { claude: 'x' } })); if (caps.length === 2) stop.abort(); return { 'RUNNER-A': load(6), 'RUNNER-B': load(6) }; } });
  await watchQueue({ fleet: w.fleet(), fleetFile: w.fleetFile, home: w.home, queueFile: w.queueFile, io }, { gapMs: 10, signal: stop.signal });
  assert.deepEqual(caps, ['6/6', '2/2']);
});

test('watch: a drain change takes effect on the next pass without restarting the watcher', async (t) => {
  const w = world(t);
  w.units([unit('U1')]);
  const settings = JSON.parse(readFileSync(w.fleetFile, 'utf8'));
  settings.runners[0].drain = true;
  writeFileSync(w.fleetFile, JSON.stringify(settings));
  const stop = new AbortController(), before = [];
  const io = w.io({ readLoads: async () => {
    before.push(w.calls.started.length);
    if (before.length === 1) {
      settings.runners[0].drain = false;
      writeFileSync(w.fleetFile, JSON.stringify(settings));
    } else stop.abort();
    return { 'RUNNER-A': load(5), 'RUNNER-B': load(6) };
  } });
  await watchQueue({ fleet: w.fleet(), fleetFile: w.fleetFile, home: w.home, queueFile: w.queueFile, options: { place: 'U1=RUNNER-A' }, io }, { gapMs: 1, signal: AbortSignal.any([stop.signal, AbortSignal.timeout(5000)]) });
  assert.deepEqual(before, [0, 0]);
  assert.deepEqual(w.calls.started.map((s) => [s.name, s.runner]), [['u1', 'RUNNER-A']]);
});

test('watch: a queue edit during the second load probe is visible to that pass like a fresh shadow', async (t) => {
  const w = world(t);
  w.units([unit('U1', { machineClass: 'leader' })]);
  const fleet = w.fleet();
  const stop = new AbortController();
  let passes = 0, shadow;
  const io = w.io({ readLoads: async () => {
    if (++passes === 2) {
      assert.deepEqual(w.calls.started, [], 'the first pass correctly leaves the leader unit alone');
      w.units([unit('U1')]);
      shadow = await fillPass({ fleet, queueFile: w.queueFile, io: w.io(), shadow: true });
      stop.abort();
    }
    return { 'RUNNER-A': load(5), 'RUNNER-B': load(6) };
  } });
  await watchQueue({ fleet, queueFile: w.queueFile, io }, { gapMs: 1, signal: stop.signal });
  assert.deepEqual(shadow.picks, [{ id: 'U1', runner: 'RUNNER-A' }]);
  assert.deepEqual(JSON.parse(readFileSync(fleet.state, 'utf8')).lastPass.launched, shadow.picks.map((p) => p.id));
});

test('watch self-check: a hold lifted after the pass read state is seen by shadow and the watcher replans before launching', async (t) => {
  const w = world(t);
  w.units([unit('U1'), unit('U2'), unit('U3')]);
  const fleet = w.fleet(), stop = new AbortController(), reads = [];
  const before = { launched: { U0: { name: 'u0', ended: 'earlier' } }, hold: ['U1', 'U2'], skip: ['U3'], throttled: { sonnet: 1 } };
  writeFileSync(fleet.state, JSON.stringify(before));
  const io = w.io({ readLoads: async (f, { lower }) => {
    reads.push(lower);
    return { 'RUNNER-A': load(5), 'RUNNER-B': load(6) };
  } });
  let done = 0;
  const onLine = (line) => {
    if (reads.length === 2 && line.includes(' pass: running ')) {
      const disk = JSON.parse(readFileSync(fleet.state, 'utf8'));
      writeFileSync(fleet.state, JSON.stringify({ ...disk, hold: ['U2'] }));
    }
    if (line.includes(' pass done: ') && ++done === 2) stop.abort();
  };
  await watchQueue({ fleet, queueFile: w.queueFile, options: { retry: 'U1' }, io, onLine }, { gapMs: 1, signal: stop.signal, checkEvery: 2 });
  assert.deepEqual(reads, [true, true, false, true], 'the check uses a fresh read-only probe, then a single live replan');
  assert.deepEqual(w.calls.started.map((s) => s.name), ['u1-r1'], 'the retry option was not applied again');
  assert.deepEqual(w.calls.fetched, []);
  const disk = JSON.parse(readFileSync(fleet.state, 'utf8'));
  assert.deepEqual([disk.launched.U0, disk.hold, disk.skip, disk.throttled, disk.retry], [before.launched.U0, ['U2'], before.skip, before.throttled, { U1: 1 }]);
  const log = readFileSync(fleet.log, 'utf8');
  assert.match(log, /watcher stale: watch-only -; shadow-only U1; discarding the plan and rereading inputs/);
  assert.ok(log.indexOf('watcher stale:') < log.indexOf('launched U1 '));
});

test('watch self-check: the same unit set on different runners does not reset the pass', async (t) => {
  const w = world(t);
  w.units([unit('U1'), unit('U2')]);
  const fleet = w.fleet(), stop = new AbortController(), reads = [];
  const io = w.io({ readLoads: async (f, { lower }) => {
    reads.push(lower);
    return { 'RUNNER-A': load(reads.length === 2 ? 5 : 6), 'RUNNER-B': load(lower ? 6 : 5) };
  } });
  let done = 0;
  const onLine = (line) => { if (line.includes(' pass done: ') && ++done === 2) stop.abort(); };
  await watchQueue({ fleet, queueFile: w.queueFile, options: { only: 'U2' }, io, onLine }, { gapMs: 1, signal: stop.signal, checkEvery: 2 });
  assert.deepEqual(reads, [true, true, false]);
  assert.deepEqual(w.calls.started.map((s) => [s.name, s.runner]), [['u2', 'RUNNER-A']]);
  assert.doesNotMatch(readFileSync(fleet.log, 'utf8'), /watcher stale:/);
});

test('commit: a pick starts from the commit its base pins, and a pinned commit the workspace lacks is fetched by its id or refused', async (t) => {
  const w = world(t);
  const pinned = 'a'.repeat(40), lost = 'e'.repeat(40), main = 'd'.repeat(40);
  w.units([unit('U1', { base: 'project@' + pinned }), unit('U2'), unit('U3', { base: 'project@' + lost })]);
  const asked = [];
  const git = async (dir, args) => {
    asked.push(args.join(' '));
    if (args[0] !== 'rev-parse') return '';
    const ref = args.at(-1).replace('^{commit}', '');
    return ref === 'origin/main' ? main + '\n' : ref === pinned ? pinned + '\n' : '';
  };
  const lines = [];
  await fillPass({ fleet: w.fleet(), queueFile: w.queueFile, io: w.io({ git, readLoads: async () => ({ 'RUNNER-A': load(0), 'RUNNER-B': load(0) }) }), onLine: (l) => lines.push(l) });
  const started = Object.fromEntries(w.calls.started.map((c) => [c.name, c.sha]));
  assert.equal(started.u1, pinned, 'a relaunch pinned to its cut work starts on that work');
  assert.equal(started.u2, main, 'origin/main stays the default');
  assert.equal(started.u3, undefined, 'a pinned commit nobody holds never starts');
  assert.ok(asked.includes('fetch -q origin ' + lost), 'the missing pinned commit is fetched by its id first');
  assert.ok(lines.some((l) => l.includes('U3') && l.includes(lost) && /no commit/.test(l)), 'the refusal is logged');
});

test('unreachable runner: a launched session on a runner whose load reading did not answer stays launched, uncut and unmarked', async (t) => {
  // 2026-12-03 11:47-11:54: the leader left the runners' network, every ssh read timed out, and the pass cut nine live sessions as "(no session)".
  const w = world(t);
  w.units([unit('U1')]);
  const fleet = w.fleet();
  writeFileSync(fleet.state, JSON.stringify({ launched: { U1: { name: 'u1', host: 'RUNNER-A', at: '2026-12-03 10:00:00', model: 'opus', minutes: 30 } }, skip: [], hold: [] }));
  const queueBefore = readFileSync(w.queueFile, 'utf8');
  const io = w.io({ readLoads: async () => ({ 'RUNNER-A': null, 'RUNNER-B': load(6) }), sessionStatus: async () => '(no session)\n' });
  await fillPass({ fleet, queueFile: w.queueFile, io });
  const state = JSON.parse(readFileSync(fleet.state, 'utf8'));
  assert.equal(state.launched.U1.ended, undefined);
  assert.equal(state.cut?.U1, undefined);
  assert.equal(readFileSync(w.queueFile, 'utf8'), queueBefore);
  assert.deepEqual(w.calls.fetched, []);
});

test('unreachable runner: a session status read whose ssh did not connect keeps the session launched', async (t) => {
  const w = world(t);
  w.units([unit('U1')]);
  const fleet = w.fleet();
  writeFileSync(fleet.state, JSON.stringify({ launched: { U1: { name: 'u1', host: 'RUNNER-A', at: '2026-12-03 10:00:00', model: 'opus', minutes: 30 } }, skip: [], hold: [] }));
  const io = w.io({ readLoads: async () => ({ 'RUNNER-A': load(6), 'RUNNER-B': load(6) }), sessionStatus: async () => '(runner unreachable: ssh: connect to host runner-a.example port 22: Connection timed out)\n' });
  await fillPass({ fleet, queueFile: w.queueFile, io });
  const state = JSON.parse(readFileSync(fleet.state, 'utf8'));
  assert.equal(state.launched.U1.ended, undefined);
  assert.equal(state.cut?.U1, undefined);
});

test('state edits during a pass: a hold, skip or release written while a pass runs holds for that pass and survives its save', async (t) => {
  // 2026-12-04 09:33: a pass that had read the state before six units were held launched them and saved the state without their holds.
  const w = world(t);
  w.units([unit('U1'), unit('U2'), unit('U3'), unit('U4')]);
  const fleet = w.fleet();
  writeFileSync(fleet.state, JSON.stringify({ launched: {}, skip: [], hold: ['U3'] }));
  // Another process edits the state after the pass read it: U1 held, U2 skipped, U3 released.
  const edit = () => { const s = JSON.parse(readFileSync(fleet.state, 'utf8')); s.hold = ['U1']; s.skip = ['U2']; writeFileSync(fleet.state, JSON.stringify(s)); };
  const io = w.io({ readLoads: async () => { edit(); return { 'RUNNER-A': load(0), 'RUNNER-B': load(0) }; } });
  const r = await fillPass({ fleet, queueFile: w.queueFile, io });
  assert.deepEqual(w.calls.started.map((s) => s.name), ['u4'], 'the held and the skipped unit do not start; the released one waits for the next pass');
  assert.deepEqual(r.launched, ['U4']);
  const state = JSON.parse(readFileSync(fleet.state, 'utf8'));
  assert.deepEqual(state.hold, ['U1']);
  assert.deepEqual(state.skip, ['U2']);
  assert.equal(state.launched.U4.name, 'u4');
  const next = await fillPass({ fleet, queueFile: w.queueFile, io: w.io({ readLoads: async () => ({ 'RUNNER-A': load(0), 'RUNNER-B': load(0) }) }) });
  assert.deepEqual(next.launched, ['U3'], 'the released unit starts on the next pass');
});
