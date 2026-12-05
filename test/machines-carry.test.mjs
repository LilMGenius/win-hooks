import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { findGit } from '../src/git.mjs';
import { carrySession } from '../src/machines/carry.mjs';
import { chooseUnits, fillPass, ledgerKey, readFleet } from '../src/machines/queue.mjs';
import { statusScript } from '../src/machines/session.mjs';

// Every value is invented. A bare folder stands in for the repository's GitHub remote and a folder of clones for the runner, so no test
// reaches a network.
const RUNNER = { id: 'RUNNER-A', host: 'runner-a.example', machine: 'MACHINE-A', cap: 1 };
const g = (cwd, ...args) => execFileSync('git', ['-c', 'user.name=Test Person', '-c', 'user.email=person@example.com', '-c', 'init.defaultBranch=main', '-c', 'commit.gpgSign=false', ...args], { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
const commit = (dir, file, text) => { writeFileSync(path.join(dir, file), text); g(dir, 'add', file); g(dir, 'commit', '-q', '-m', 'change ' + file); return g(dir, 'rev-parse', 'HEAD'); };
const unit = (id, more = {}) => ({ id, name: id.toLowerCase(), repository: 'project', base: 'project@origin/main', machineClass: 'any runner', startNow: 'queued', files: ['src/' + id + '.mjs'], prompt: 'prompts/' + id + '.md', minutes: 30, ledgerEntry: 'project TODO.local.md entry ' + id, ...more });

async function world(t, units) {
  const base = mkdtempSync(path.join(os.tmpdir(), 'agenv-carry-test-'));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const git = await findGit();
  const remote = path.join(base, 'remote', 'project.git');
  mkdirSync(remote, { recursive: true });
  g(remote, 'init', '-q', '--bare');
  const seed = path.join(base, 'seed');
  g(base, 'clone', '-q', remote, seed);
  commit(seed, 'README.md', 'project\n');
  g(seed, 'push', '-q', 'origin', 'HEAD:refs/heads/main');
  const workspace = path.join(base, 'work');
  mkdirSync(path.join(workspace, 'prompts'), { recursive: true });
  g(workspace, 'clone', '-q', remote, 'project');
  const runnerDir = path.join(base, 'runner');
  // A session's work checkout on the runner: a clone of the base on fleet/<name> with commits of its own that no remote holds.
  const plant = (name, commits = 1, { folder = 'work', origin = remote } = {}) => {
    const work = path.join(runnerDir, 'sessions', name, folder);
    mkdirSync(path.dirname(work), { recursive: true });
    g(base, 'clone', '-q', origin, work);
    g(work, 'checkout', '-q', '-b', 'fleet/' + name);
    let head = g(work, 'rev-parse', 'HEAD');
    for (let i = 0; i < commits; i += 1) head = commit(work, name + '-' + i + '.txt', name + ' ' + i + '\n');
    return { work, head };
  };
  const queueFile = path.join(base, 'queue', 'QUEUE.json');
  mkdirSync(path.dirname(queueFile));
  for (const u of units) writeFileSync(path.join(workspace, u.prompt), 'Do ' + u.id + '.\n');
  writeFileSync(queueFile, JSON.stringify({ units, note: 'kept' }));
  const fleetFile = path.join(base, 'fleet.json');
  writeFileSync(fleetFile, JSON.stringify({ runners: [RUNNER], runnerRoot: 'C:/runner', workspace, agentCli: 'agents/cli/agent.exe', routes: { claude: 'http://127.0.0.1:9' } }));
  const fleet = readFleet(fleetFile, { queueFile, home: base });
  const live = [], status = {}, last = {};
  const io = {
    readLoads: async () => ({ 'RUNNER-A': { running: 1, freeGB: 20, names: live, skills: new Set() } }),
    roster: () => ({ names: new Set(), spaces: new Set() }),
    sessionStatus: async (f, runner, name) => status[name] ?? '(no session)',
    doneSessions: async () => [],
    fetchEnded: async (f, runner, name) => ({ fetch: 'git fetch x refs/heads/fleet/' + name, tip: '', last: last[name] ?? '' }),
    gatherInputs: async () => { throw new Error('no launch expected: the runner is full'); },
    ensureShared: async () => { throw new Error('no shared input expected'); },
    startSession: async () => { throw new Error('no launch expected: the runner is full'); },
    git: async (dir, args) => { try { return g(dir, ...args); } catch { return ''; } },
    carry: (f, runner, opts) => carrySession({ git, env: process.env, source: path.join(runnerDir, 'sessions', opts.name, 'work'), ...opts }),
  };
  const launched = (ids) => writeFileSync(fleet.state, JSON.stringify({ launched: Object.fromEntries(ids.map((id) => [id, { name: id.toLowerCase(), host: 'RUNNER-A', at: 'earlier', model: 'opus', minutes: 30 }])) }));
  const state = () => JSON.parse(readFileSync(fleet.state, 'utf8'));
  const queue = () => JSON.parse(readFileSync(queueFile, 'utf8'));
  const log = () => readFileSync(fleet.log, 'utf8');
  return { base, remote, fleet, queueFile, plant, live, status, last, io, launched, state, queue, log, pass: () => fillPass({ fleet, queueFile, io }) };
}

test('carry: a live session\'s commits that no origin ref holds go to refs/rescue/<name> on the remote each pass, and no branch is made', async (t) => {
  const w = await world(t, [unit('U1')]);
  const s = w.plant('u1', 2);
  w.launched(['U1']);
  w.live.push('u1');
  await w.pass();
  assert.equal(g(w.remote, 'rev-parse', 'refs/rescue/u1'), s.head);
  assert.equal(g(w.remote, 'for-each-ref', '--format=%(refname)', 'refs/heads'), 'refs/heads/main', 'no branch is created on the remote');
  assert.deepEqual([w.state().carried.u1.sha, w.state().carried.u1.to, w.state().launched.U1.ended], [s.head, 'refs/rescue/u1', undefined]);
  assert.match(w.log(), new RegExp('carry U1 u1 on RUNNER-A: ' + s.head.slice(0, 12) + ' to refs/rescue/u1, 2 commit\\(s\\) no origin ref held'));
  await w.pass();
  assert.equal(w.log().match(/ carry U1 /g).length, 1, 'an unchanged head is not pushed again');
  // The session rewrote its last commit: the ref is force-updated to the new head.
  g(s.work, 'commit', '--amend', '-q', '-m', 'rewritten');
  const rewritten = g(s.work, 'rev-parse', 'HEAD');
  await w.pass();
  assert.equal(g(w.remote, 'rev-parse', 'refs/rescue/u1'), rewritten);
  assert.equal(w.state().carried.u1.sha, rewritten);
  assert.equal(w.log().match(/ carry U1 /g).length, 2);
  assert.equal(w.queue().units[0].ledgerEntry, 'project TODO.local.md entry U1', 'a live session gets no cut note');
});

test('carry: a second clone in the session goes to its own origin rescue ref even when work has not moved', async (t) => {
  const w = await world(t, [unit('U1')]);
  const primary = w.plant('u1');
  w.launched(['U1']);
  w.live.push('u1');
  await w.pass();
  assert.equal(g(w.remote, 'rev-parse', 'refs/rescue/u1'), primary.head);

  const secondRemote = path.join(w.base, 'remote', 'second.git');
  g(w.base, 'clone', '-q', '--bare', w.remote, secondRemote);
  g(w.fleet.workspace, 'clone', '-q', secondRemote, 'second');
  const second = w.plant('u1', 1, { folder: 'scratch/second clone', origin: secondRemote });
  const secondRef = () => g(secondRemote, 'for-each-ref', '--format=%(objectname)', 'refs/rescue/u1');
  assert.equal(secondRef(), '', 'the second head exists only on the runner');
  await w.pass();
  assert.equal(secondRef(), second.head, 'carry the second head to the second repository');
  assert.equal(g(w.remote, 'rev-parse', 'refs/rescue/u1'), primary.head, 'do not replace work’s rescue ref');
  assert.equal(w.state().carried.u1.sha, primary.head, 'queue state still describes work');
  assert.equal(g(secondRemote, 'for-each-ref', '--format=%(refname)', 'refs/heads'), 'refs/heads/main');

  const next = commit(second.work, 'next.txt', 'only the second clone moved\n');
  await w.pass();
  assert.equal(secondRef(), next);

  const unrelated = path.join(w.base, 'unrelated', 'second.git');
  mkdirSync(path.dirname(unrelated));
  g(w.base, 'clone', '-q', '--bare', secondRemote, unrelated);
  g(second.work, 'remote', 'set-url', 'origin', unrelated);
  commit(second.work, 'unrelated.txt', 'same repository name, different origin\n');
  await w.pass();
  assert.equal(secondRef(), next, 'a matching basename alone cannot select a push destination');
  assert.equal(g(unrelated, 'for-each-ref', '--format=%(refname)', 'refs/rescue/u1'), '', 'carry does not push to a runner-selected URL');
  assert.match(w.log(), /carry FAILED U1 .*workspace origin does not match/);
});

test('cut mark: a session cut by its time limit or ended on a non-zero exit is carried, gets the cut note and stays in the queue', async (t) => {
  const w = await world(t, [unit('U1'), unit('U2')]);
  const one = w.plant('u1'), two = w.plant('u2');
  w.launched(['U1', 'U2']);
  w.status.u1 = 'u1 | done exit 1, time limit, 40 turns, 4500 s, cli estimate $3';
  w.status.u2 = 'u2 | done exit 2, 3 turns, 60 s, cli estimate $1';
  await w.pass();
  const [u1, u2] = w.queue().units;
  assert.equal(u1.ledgerEntry, 'project TODO.local.md entry U1; cut: MACHINE-A C:/runner/sessions/u1/work, ' + one.head.slice(0, 12) + ' (carried to refs/rescue/u1)');
  assert.equal(u2.ledgerEntry, 'project TODO.local.md entry U2; cut: MACHINE-A C:/runner/sessions/u2/work, ' + two.head.slice(0, 12) + ' (carried to refs/rescue/u2)');
  assert.equal(w.queue().note, 'kept', 'the queue file\'s other keys are kept');
  assert.equal(g(w.remote, 'rev-parse', 'refs/rescue/u1'), one.head);
  const st = w.state();
  assert.deepEqual([st.launched.U1, st.launched.U2, st.retry], [undefined, undefined, { U1: 1, U2: 1 }], 'never closed: both are retry candidates');
  assert.deepEqual([st.cut.U1[0].name, st.cut.U1[0].sha, st.cut.U2[0].name], ['u1', one.head, 'u2']);
  assert.equal(st.lastPass.waiting, 2, 'both wait in the queue for a slot');
  assert.match(w.log(), /cut U1 u1 on RUNNER-A: the time limit; ledger line marked, runs next as u1-r1/);
  assert.match(w.log(), /cut U2 u2 on RUNNER-A: exit 2; ledger line marked, runs next as u2-r1/);
});

test('cut mark: a DONE session whose head is on a remote gets no note, and one whose head could not be carried does', async (t) => {
  const w = await world(t, [unit('U1'), unit('U2'), unit('U3')]);
  const onMain = w.plant('u1', 0), carried = w.plant('u2', 1);
  w.launched(['U1', 'U2', 'U3']);
  for (const [n, s] of [['u1', onMain], ['u2', carried], ['u3', null]]) { w.status[n] = n + ' | done exit 0, 9 turns, 600 s'; w.last[n] = 'DONE ' + n + ' ' + (s?.head ?? 'f'.repeat(40)); }
  await w.pass();
  const [u1, u2, u3] = w.queue().units;
  const st = w.state();
  assert.equal(u1.ledgerEntry, 'project TODO.local.md entry U1', 'the head is on origin/main');
  assert.equal(g(w.remote, 'for-each-ref', '--format=%(refname)', 'refs/rescue/u1'), '', 'a head an origin branch holds is not pushed');
  assert.equal(u2.ledgerEntry, 'project TODO.local.md entry U2', 'the carry put the head on the remote');
  assert.equal(g(w.remote, 'rev-parse', 'refs/rescue/u2'), carried.head);
  assert.ok(st.launched.U1.ended && st.launched.U2.ended && !st.retry?.U1 && !st.retry?.U2);
  assert.match(u3.ledgerEntry, /^project TODO\.local\.md entry U3; cut: MACHINE-A C:\/runner\/sessions\/u3\/work, no commit read \(not carried: .+\)$/);
  assert.deepEqual([st.launched.U3, st.retry.U3], [undefined, 1]);
  assert.match(w.log(), /carry FAILED U3 u3 on RUNNER-A: /);
});

test('cut mark: a session that ended on its own BLOCKED line is terminal: no cut note and no retry, even with no exit code', async (t) => {
  const w = await world(t, [unit('U1'), unit('U2')]);
  const one = w.plant('u1'), two = w.plant('u2');
  w.launched(['U1', 'U2']);
  w.status.u1 = 'u1 | done exit , 31 turns, 240 s';
  w.last.u1 = 'BLOCKED u1 the fixture copy and the version probe were refused by the allow list';
  w.status.u2 = 'u2 | done exit 1, time limit, 40 turns, 4500 s';
  w.last.u2 = 'BLOCKED u2 the inputs lack the batch copies';
  await w.pass();
  const [u1, u2] = w.queue().units;
  const st = w.state();
  assert.equal(u1.ledgerEntry, 'project TODO.local.md entry U1', 'a BLOCKED session gets no cut note');
  assert.equal(u2.ledgerEntry, 'project TODO.local.md entry U2', 'BLOCKED wins over the time limit');
  assert.ok(st.launched.U1.ended && st.launched.U2.ended, 'both stay ended, so neither waits in the queue');
  assert.deepEqual([st.retry?.U1, st.retry?.U2, st.cut?.U1, st.cut?.U2], [undefined, undefined, undefined, undefined]);
  assert.equal(g(w.remote, 'rev-parse', 'refs/rescue/u1'), one.head, 'its commits are still carried');
  assert.equal(g(w.remote, 'rev-parse', 'refs/rescue/u2'), two.head);
  assert.doesNotMatch(w.log(), / cut U[12] /);
});

test('ledger key: a cut note leaves the entry one unit serves, so one entry still has one dispatch, and the status line names a time limit', async () => {
  assert.equal(ledgerKey({ ledgerEntry: 'project TODO.local.md E; cut: MACHINE-A C:/runner/sessions/u1/work, abc (carried to refs/rescue/u1)' }), 'project TODO.local.md E');
  const units = [unit('U1', { ledgerEntry: 'project TODO.local.md E; cut: MACHINE-A C:/runner/sessions/u1/work, abc (carried to refs/rescue/u1)' }), unit('U2', { ledgerEntry: 'project TODO.local.md E' })];
  const r = await chooseUnits({ units, state: { launched: { U1: { name: 'u1-r1' } } }, runners: [{ id: 'RUNNER-A', cap: 6 }], loads: { 'RUNNER-A': { running: 0, freeGB: 20, names: [], skills: null } }, cap: 6, minFreeGB: 3, running: ['U1'], hasCheckout: () => true, commitOf: async () => 'a'.repeat(40), wantsOf: () => [] });
  assert.deepEqual(r.picks, []);
  assert.match(statusScript('C:/runner', 'u1'), /time limit/);
});
