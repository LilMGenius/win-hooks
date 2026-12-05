import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { fillPass } from '../src/machines/queue.mjs';
import { launchFile } from '../src/machines/session.mjs';

// The session wrapper that runs on a runner, against a test double of the agent CLI: a write session that ends its turn with no DONE or
// BLOCKED line in STATUS.md runs again on the same conversation until it writes one, and the guards stop the chain. Windows only: the
// wrapper finds what a CLI left running through Windows' process table.
const windowsOnly = { skip: process.platform !== 'win32' && 'the wrapper reads the Windows process table' };
const here = path.dirname(fileURLToPath(import.meta.url));
const RUN = path.join(here, '..', 'src', 'machines', 'session-run.mjs');
const FAKE = path.join(here, 'fixtures', 'fake-agent-cli.mjs');
const ASKS = 'Write STATUS.md at the root of your work folder; its last line is DONE x <sha> or BLOCKED x <reason>.';
// The model route the wrapper probes before a continuation: a server in its own process, since spawnSync blocks this one.
async function server(script) {
  const p = spawn(process.execPath, ['-e', script], { stdio: ['ignore', 'pipe', 'inherit'] });
  const port = await new Promise((r) => p.stdout.once('data', (d) => r(Number(String(d).trim()))));
  return { base: 'http://127.0.0.1:' + port, stop: () => p.kill() };
}
const listen = '.listen(0, "127.0.0.1", function () { console.log(this.address().port); })';
const up = process.platform === 'win32' ? await server('require("http").createServer((q, s) => { s.writeHead(200); s.end(); })' + listen) : null;
after(() => up?.stop());

function session({ prompt = ASKS, mode = 'write', effort = null, route = up.base, more = {} } = {}) {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'agenv-session-run-'));
  fs.mkdirSync(path.join(d, 'work'));
  fs.writeFileSync(path.join(d, 'prompt.txt'), prompt);
  fs.writeFileSync(path.join(d, 'launch.json'), JSON.stringify({ mode, model: 'fake', minutes: 30, effort, cli: FAKE, routes: { claude: route }, token: 'placeholder', env: { FAKE_EXTRA: 'from launch.json' }, ...more }));
  return d;
}
const env = (plan, more = {}) => ({ ...process.env, SESSION_RUN_POLL_MS: '1000', SESSION_RUN_AFTER_ANSWER_MS: '2000', SESSION_RUN_GRACE_MS: '2000', FAKE_WORK_MS: '3000', FAKE_PLAN: plan, ...more });
const run = (args, plan, more = {}) => spawnSync(process.execPath, [RUN, ...args], { env: env(plan, more), encoding: 'utf8', timeout: 180000 });
const read = (d, f) => fs.readFileSync(path.join(d, f), 'utf8');
const json = (d, f) => JSON.parse(read(d, f));
const lastLine = (d) => read(d, 'work/STATUS.md').trim().split(/\r?\n/).at(-1);
// Answers only: a resumed run also prints an empty result of no turn first.
const results = (d) => read(d, 'out/stream.jsonl').split('\n').filter((l) => l.includes('"type":"result"') && !l.includes('"num_turns":0')).length;
const calls = (d) => read(d, 'work/calls.jsonl').trim().split('\n').map((l) => JSON.parse(l));

test('continuation: with no DONE or BLOCKED line it waits for the background child, continues the conversation once and ends on DONE', windowsOnly, () => {
  const d = session();
  const r = run([d], 'background');
  assert.equal(r.status, 0, r.stderr);
  assert.match(lastLine(d), /^DONE fake-session/);
  const c = calls(d);
  assert.equal(c.length, 2);
  assert.deepEqual([c[0].resume, c[1].resume], [null, 'fake-conversation-1']);
  assert.match(c[1].prompt, /Do not end your turn until the last line of STATUS\.md is DONE or BLOCKED/);
  assert.deepEqual([c[0].background, c[0].maxTimeout, c[0].gitPrompt, c[0].baseUrl, c[0].extra, c[0].model], ['1', '2700000', '0', up.base, 'from launch.json', 'fake']);
  assert.equal(results(d), 2);
  const st = json(d, 'out/status.json');
  assert.deepEqual([st.continues, st.continueStop], [1, 'STATUS.md ends with DONE']);
  assert.equal(json(d, 'out/continues.json').count, 1);
  assert.ok(fs.existsSync(path.join(d, 'out/DONE')));
  assert.match(read(d, 'out/runner.log'), /waiting for \d+ left-over processes before continuing: .*node\.exe/);
  assert.match(read(d, 'out/runner.log'), /the left-over processes ended by themselves/);
  assert.equal(read(d, 'out/result.md').trim(), 'continued answer');
});

test('continuation prompts: launch.json may carry the person\'s own wording', windowsOnly, () => {
  const d = session({ more: { continuePrompt: 'Finish what you started; write DONE or BLOCKED in STATUS.md.' } });
  assert.equal(run([d], 'background').status, 0);
  assert.equal(calls(d)[1].prompt, 'Finish what you started; write DONE or BLOCKED in STATUS.md.');
});

test('effort: an effort reaches the CLI and the records, and one the CLI lacks is refused before any call', windowsOnly, () => {
  const d = session({ effort: 'high' });
  assert.equal(run([d], 'blocked').status, 0);
  assert.equal(calls(d)[0].effort, 'high');
  assert.deepEqual([json(d, 'out/session.json').effort, json(d, 'out/status.json').effort], ['high', 'high']);
  const e = session({ effort: 'turbo' });
  assert.notEqual(run([e], 'blocked').status, 0);
  assert.ok(!fs.existsSync(path.join(e, 'work', 'calls.jsonl')), 'no CLI call with an effort it does not take');
  assert.match(read(e, 'out/runner.log'), /effort turbo is not one the CLI takes/);
});

const readTools = ['Read', 'Glob', 'Grep', 'LS', 'WebSearch', 'WebFetch', 'TodoWrite', 'Task'];
const writeTools = [...readTools, 'Edit', 'MultiEdit', 'Write', 'NotebookEdit', 'Bash'];
const readDeny = ['Edit', 'MultiEdit', 'Write', 'NotebookEdit', 'Bash'];

function checkAllowed(d, expected) {
  const r = run([d], 'blocked');
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(calls(d)[0].allowed.split(','), expected);
  const permissions = json(d, 'config/settings.json').permissions;
  assert.deepEqual(permissions.allow, expected);
  assert.equal(permissions.defaultMode, undefined, 'keep the normal permission mode');
  return permissions.deny;
}

function checkWrite(d, deniedTools) {
  const deny = checkAllowed(d, writeTools);
  assert.deepEqual(deny.filter((rule) => /^Bash\((uv|python|docker|codex)(\.exe)?:\*\)$/.test(rule)).sort(),
    deniedTools.flatMap((tool) => [`Bash(${tool}:*)`, `Bash(${tool}.exe:*)`]).sort());
  return deny;
}

test('permissions: write can run ordinary Bash commands while read still denies the entire tool', windowsOnly, () => {
  checkWrite(session(), ['uv', 'python', 'docker', 'codex']);
  assert.deepEqual(checkAllowed(session({ mode: 'read', more: { needs: ['uv', 'python', 'docker'] } }), readTools), readDeny);
});

test('permissions: the broader Bash grant does not grant direct push, signing or GitHub account commands', windowsOnly, () => {
  const deny = checkWrite(session({ more: { needs: ['git', 'gh', 'gpg'] } }), ['uv', 'python', 'docker', 'codex']);
  for (const rule of ['Bash(git push:*)', 'Bash(git * push *)', 'Bash(git.exe push:*)', 'Bash(git commit -S*)',
    'Bash(git * --gpg-sign*)', 'Bash(git tag -s*)', 'Bash(gpg:*)', 'Bash(gh:*)', 'Bash(gh.exe:*)']) {
    assert.ok(deny.includes(rule), rule);
  }
});

test('permissions: write needs lift only the matching opt-in denies', windowsOnly, () => {
  checkWrite(session({ more: { needs: ['python', 'docker', 'python', 'python3', 'uvx', 'Bash(*)'] } }), ['uv', 'codex']);
  checkWrite(session({ more: { needs: 'uv' } }), ['uv', 'python', 'docker', 'codex']);
});

test('permissions: a write unit that needs codex may run codex exec', windowsOnly, () => {
  checkWrite(session({ more: { needs: ['codex'] } }), ['uv', 'python', 'docker']);
  assert.deepEqual(checkAllowed(session({ mode: 'read', more: { needs: ['codex'] } }), readTools), readDeny);
});

test('permissions: the queue sends only per-unit needs to launch.json and the CLI', windowsOnly, async (t) => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'agenv-queue-needs-'));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  const at = (name) => path.join(base, name);
  const rows = [{ id: 'A', name: 'with-uv', needs: ['uv'] }, { id: 'B', name: 'no-needs' }].map((u) => ({ ...u, base: 'project@main', repository: 'project', prompt: 'prompt.md' }));
  fs.mkdirSync(at('project/.git'), { recursive: true });
  fs.writeFileSync(at('prompt.md'), 'Run the unit.');
  fs.writeFileSync(at('queue.json'), JSON.stringify({ units: rows }));
  const model = 'gpt-6.2-astra';
  fs.writeFileSync(at('omo.json'), JSON.stringify({ '[codex]': { agents: { worker: { model, reasoning: 'low' } } } }));
  fs.writeFileSync(at('models.json'), JSON.stringify({ modelDiscovery: { knownModels: { relay: { ids: [model] } } } }));
  const fleet = {
    runners: [{ id: 'RUNNER-A', cap: 2 }], cap: 2, minFreeGB: 0, workspace: base, inputsRoot: base, promptsDir: at('prompts'), promptNotes: [],
    state: at('state.json'), log: at('queue.log'), alertFile: at('alerts.md'), sweep: { hours: 24 }, agentCli: FAKE, routes: { claude: 'http://127.0.0.1:1', gpt: up.base },
    sessionPrompts: { continuePrompt: 'Finish the unit.', needs: ['docker'] },
    models: { omo: at('omo.json'), routes: at('models.json'), modelchk: at('prompt.md'), ladder: at('prompt.md'), decisions: [], whenThrottled: {} },
  };
  const launch = {};
  const io = {
    readLoads: async () => ({ 'RUNNER-A': { running: 0, names: [], freeGB: 10 } }),
    roster: () => ({ names: new Set(), spaces: new Set() }),
    git: async () => 'a'.repeat(40),
    gatherInputs: async () => ({ bytes: 0, skipped: 0, shared: [] }),
    doneSessions: async () => [],
    startSession: async (f, runner, opts) => { launch[opts.name] = JSON.parse(JSON.stringify(launchFile(f, opts))); return { ok: true }; },
  };
  await fillPass({ fleet, queueFile: at('queue.json'), io });
  assert.deepEqual(launch['with-uv'].needs, ['uv']);
  assert.ok(!Object.hasOwn(launch['no-needs'], 'needs'));
  checkWrite(session({ more: launch['with-uv'] }), ['python', 'docker', 'codex']);
  checkWrite(session({ more: launch['no-needs'] }), ['uv', 'python', 'docker', 'codex']);
});

test('blocked: a BLOCKED line ends the session without a continuation', windowsOnly, () => {
  const d = session();
  assert.equal(run([d], 'blocked').status, 0);
  assert.equal(calls(d).length, 1);
  assert.equal(json(d, 'out/status.json').continueStop, 'STATUS.md ends with BLOCKED');
});

test('cap: a session that never writes DONE stops after three continuations', windowsOnly, () => {
  const d = session();
  assert.equal(run([d], 'never').status, 0);
  assert.equal(calls(d).length, 4);
  const st = json(d, 'out/status.json');
  assert.equal(st.continues, 3);
  assert.match(st.continueStop, /^continued 3 times/);
});

test('no continuation: a prompt without STATUS.md, or a read session, runs once', windowsOnly, () => {
  const a = session({ prompt: 'Answer in result.md.' });
  assert.equal(run([a], 'never').status, 0);
  assert.equal(json(a, 'out/status.json').continueStop, 'its prompt keeps no STATUS.md');
  const b = session({ mode: 'read' });
  assert.equal(run([b], 'never').status, 0);
  assert.equal(json(b, 'out/status.json').continueStop, 'a read session is not continued');
  assert.ok(!calls(b)[0].allowed.split(',').includes('Edit'));
});

// A session an earlier wrapper ran: its settings, its conversation and a STATUS.md that says it is still working.
function olderSession() {
  const d = session();
  fs.mkdirSync(path.join(d, 'out'));
  const began = new Date(Date.now() - 600000).toISOString();
  fs.writeFileSync(path.join(d, 'out/session.json'), JSON.stringify({ mode: 'write', model: 'fake', minutes: 30, startedAt: began }));
  fs.writeFileSync(path.join(d, 'out/stream.jsonl'), JSON.stringify({ type: 'system', subtype: 'init', model: 'fake-model', session_id: 'older-7' }) + '\n' + JSON.stringify({ type: 'result', subtype: 'success', is_error: false, num_turns: 9, duration_ms: 300000, total_cost_usd: 1, session_id: 'older-7', result: 'the check runs in the background' }) + '\n');
  fs.writeFileSync(path.join(d, 'work/STATUS.md'), '- running: the full check on 8ae5ed7.\n');
  return d;
}

test('--resume: continues a session an earlier wrapper ended, on its conversation, within what is left of its budget', windowsOnly, () => {
  const d = olderSession();
  fs.writeFileSync(path.join(d, 'out/DONE'), 'x\n');
  fs.writeFileSync(path.join(d, 'pid.txt'), '999991 999992\n');
  assert.equal(run(['--resume', d], 'background').status, 0);
  assert.equal(calls(d)[0].resume, 'older-7');
  assert.match(lastLine(d), /^DONE /);
  const st = json(d, 'out/status.json');
  assert.equal(st.continues, 1);
  assert.ok(st.durationMs >= 300000, 'the first run counts against the budget');
  assert.equal(st.costUsdByCli, 1.01);
});

function isAlive(pid) { try { process.kill(pid, 0); return true; } catch { return false; } }

test('--after: waits for a running wrapper, ends it when it outlives its answer, then continues', windowsOnly, () => {
  const d = olderSession();
  const older = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 120000)'], { stdio: 'ignore' });
  fs.writeFileSync(path.join(d, 'pid.txt'), older.pid + ' 999993\n');
  const r = run(['--after', d], 'background');
  assert.equal(r.status, 0, r.stderr);
  assert.match(read(d, 'out/runner.log'), /running wrapper: it still waited after the answer, so it was ended/);
  assert.equal(isAlive(older.pid), false);
  assert.match(lastLine(d), /^DONE /);
  assert.equal(json(d, 'out/status.json').continues, 1);
});

test('fail-fast: resumes an interrupted turn in the same checkout and conversation', windowsOnly, () => {
  const d = session();
  const r = run([d], 'fail-fast');
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(calls(d).map((c) => c.resume), [null, 'fake-conversation-1']);
  assert.match(calls(d)[1].prompt, /CLI exited unexpectedly/);
  assert.equal(read(d, 'work/checkpoint.txt'), 'work saved before the CLI exited');
  assert.match(lastLine(d), /^DONE /);
  const st = json(d, 'out/status.json');
  assert.deepEqual([st.exit, st.continues, st.routeContinues, st.failFastResumes], [0, 0, 0, 1]);
  const [crash, resume] = json(d, 'out/continues.json').runs;
  assert.deepEqual([crash.exit, crash.answered, resume.continued], [0xc0000409, false, true]);
  assert.ok(crash.cliPid > 0 && Date.parse(crash.exitedAt) >= Date.parse(crash.at));
});

test('fail-fast: a second crash leaves the nonzero exit for the queue', windowsOnly, () => {
  const d = session();
  assert.equal(run([d], 'fail-fast-loop').status, 0);
  assert.equal(calls(d).length, 2);
  const st = json(d, 'out/status.json');
  assert.equal(st.exit, 0xc0000409);
  assert.match(st.continueStop, /after one fail-fast resume/);
});

test('fail-fast: an empty resume does not turn a crash into a successful exit', windowsOnly, () => {
  const d = session();
  assert.equal(run([d], 'fail-fast-empty').status, 0);
  assert.equal(calls(d).length, 2);
  const st = json(d, 'out/status.json');
  assert.equal(st.exit, 0xc0000409);
  assert.match(st.ended, /resume gave no answer/);
});

test('fail-fast: no resume without a conversation id, a write session, or enough budget', windowsOnly, () => {
  for (const [d, plan] of [
    [session(), 'fail-fast-no-id'],
    [session({ mode: 'read' }), 'fail-fast'],
    [session({ more: { minutes: 4 } }), 'fail-fast'],
  ]) {
    assert.equal(run([d], plan).status, 0);
    assert.equal(calls(d).length, 1);
    assert.equal(json(d, 'out/status.json').exit, 0xc0000409);
  }
});

test('model route: a run that ends on the route failing waits until the route answers and continues, outside the continuation cap', windowsOnly, async () => {
  const down = await server('let n = 0; require("http").createServer((q, s) => { n++; s.writeHead(n <= 2 ? 503 : 200); s.end(); })' + listen);
  try {
    const d = session({ route: down.base });
    const r = run([d], 'route', { SESSION_RUN_ROUTE_POLL_MS: '300' });
    assert.equal(r.status, 0, r.stderr);
    assert.equal(calls(d).length, 3);
    assert.match(lastLine(d), /^DONE fake-session/);
    assert.match(calls(d)[1].prompt, /The model connection dropped/);
    const log = read(d, 'out/runner.log');
    assert.match(log, /the model route does not answer \(HTTP 503\), waiting up to 20 min/);
    assert.match(log, /the model route answers again after \d+ s/);
    assert.match(log, /continuation after the model route failed, 2 of 4/);
    const st = json(d, 'out/status.json');
    assert.equal(st.continueStop, 'STATUS.md ends with DONE');
    assert.deepEqual([st.continues, st.routeContinues], [0, 2]);
  } finally { down.stop(); }
});

test('model route: a route that does not come back ends the session with that reason', windowsOnly, async () => {
  const dead = await server('require("http").createServer((q, s) => { s.writeHead(502); s.end(); })' + listen);
  try {
    const d = session({ route: dead.base });
    assert.equal(run([d], 'route', { SESSION_RUN_ROUTE_POLL_MS: '200', SESSION_RUN_ROUTE_WAIT_MS: '1500' }).status, 0);
    assert.equal(calls(d).length, 1);
    assert.match(json(d, 'out/status.json').continueStop, /^the model route did not answer for \d+ min \(HTTP 502\)$/);
  } finally { dead.stop(); }
});

test('--resume by hand: runs once more a session whose last continuation left STATUS.md as it was', windowsOnly, () => {
  const d = session();
  assert.equal(run([d], 'still').status, 0);
  assert.equal(json(d, 'out/status.json').continueStop, 'the last continuation left STATUS.md as it was');
  assert.equal(run(['--resume', d], 'background').status, 0);
  assert.equal(calls(d).length, 3);
  assert.match(lastLine(d), /^DONE /);
  assert.equal(json(d, 'out/status.json').continues, 2);
});

test('note: --resume with --note gives the note word for word as one turn on the conversation, even after DONE', windowsOnly, () => {
  const d = olderSession();
  fs.writeFileSync(path.join(d, 'work/STATUS.md'), 'DONE x 1234abcd\n');
  fs.writeFileSync(path.join(d, 'out/DONE'), 'x\n');
  fs.writeFileSync(path.join(d, 'pid.txt'), '999991 999992\n');
  const file = path.join(d, 'note.md');
  const words = 'ADDENDUM, binding for out/SCRIPT.md.\nThe owner adds: "cut it to about 5 seconds".\n';
  fs.writeFileSync(file, words);
  assert.equal(run(['--resume', d, '--note', file], 'still').status, 0);
  const c = calls(d);
  assert.equal(c.length, 1);
  assert.deepEqual([c[0].resume, c[0].prompt], ['older-7', words]);
  assert.equal(json(d, 'out/status.json').continueStop, 'STATUS.md ends with DONE');
  assert.equal(json(d, 'out/continues.json').notes[0].chars, words.length);
  assert.match(read(d, 'out/runner.log'), /note 1 delivered as a resumed turn/);
});

test('note: --after with --note waits for the running wrapper to end by itself, never ends it, then gives the note', windowsOnly, () => {
  const d = olderSession();
  const older = spawn(process.execPath, ['-e', 'setTimeout(() => require("fs").writeFileSync(process.argv[1], "x"), 6000)', path.join(d, 'out/DONE')], { stdio: 'ignore' });
  fs.writeFileSync(path.join(d, 'pid.txt'), older.pid + ' 999993\n');
  const file = path.join(d, 'note.md');
  fs.writeFileSync(file, 'NOTE: revise SCRIPT.md.\n');
  const r = run(['--after', d, '--note', file], 'background');
  assert.equal(r.status, 0, r.stderr);
  assert.match(read(d, 'out/runner.log'), /running wrapper: it ended by itself/);
  const c = calls(d);
  assert.deepEqual([c[0].resume, c[0].prompt], ['older-7', 'NOTE: revise SCRIPT.md.\n']);
  assert.match(lastLine(d), /^DONE /);
});
