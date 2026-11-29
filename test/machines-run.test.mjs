import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { whichAll } from '../src/adapters.mjs';
import { run } from '../src/runtime.mjs';
import { RunRefusal, porcelainPaths, withSendableCommit } from '../src/machines/snapshot-commit.mjs';
import { runOnMachine, showLanes, summaryLine } from '../src/machines/remote-run.mjs';
import { localTransport } from '../src/machines/transport.mjs';

// agenv run sends a commit to another machine and runs a command there. These tests aim it at a runner folder on this machine,
// which runs the same runner half over a real lane lock, so a pass here is the whole path except the ssh hop.
const windowsOnly = { skip: process.platform !== 'win32' && 'the lane lock opens files with a Windows share mode' };
const [GIT] = await whichAll('git');

const git = async (cwd, args) => {
  const r = await run({ executable: GIT, args, cwd, timeoutMs: 60_000 });
  assert.equal(r.exit, 0, args.join(' ') + ': ' + r.stderr.text);
  return r.stdout.text.trim();
};

async function world(t) {
  const base = mkdtempSync(path.join(os.tmpdir(), 'agenv-run-test-'));
  t.after(() => rmSync(base, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }));
  const repo = path.join(base, 'project');
  mkdirSync(repo);
  await git(repo, ['init', '--quiet']);
  await git(repo, ['config', 'user.name', 'tester']);
  await git(repo, ['config', 'user.email', 'tester@example.invalid']);
  await git(repo, ['config', 'commit.gpgsign', 'false']);
  writeFileSync(path.join(repo, 'passes.test.mjs'), "import { test } from 'node:test';\ntest('passes', () => {});\n");
  writeFileSync(path.join(repo, 'notes.txt'), 'first\n');
  await git(repo, ['add', '-A']);
  await git(repo, ['commit', '--quiet', '-m', 'fixture']);
  const w = { base, repo, runner: path.join(base, 'runner'), receipts: path.join(base, 'receipts'), out: [] };
  w.go = (command, extra = {}) => runOnMachine({
    worktree: repo, command, install: null, lanes: 1, root: w.runner, receiptsDir: w.receipts,
    transportFor: (name) => localTransport({ root: w.runner, repo: name }), onLine: (line) => w.out.push(line), ...extra,
  });
  return w;
}

test('a clean worktree sends its HEAD and a dirty one sends a snapshot that leaves the worktree as it was', async (t) => {
  const w = await world(t);
  const head = await git(w.repo, ['rev-parse', 'HEAD']);
  const clean = await withSendableCommit({ worktree: w.repo }, async (s) => s);
  assert.deepEqual([clean.commit, clean.paths], [head, []]);

  writeFileSync(path.join(w.repo, 'notes.txt'), 'edited\n');
  writeFileSync(path.join(w.repo, 'new.txt'), 'untracked\n');
  const before = await git(w.repo, ['status', '--porcelain=v1']);
  const seen = await withSendableCommit({ worktree: w.repo }, async (s) => ({
    ...s,
    parent: (await run({ executable: s.git, args: ['rev-list', '--parents', '-n', '1', s.commit], cwd: s.root, env: s.gitEnv })).stdout.text.trim().split(' ')[1],
    notes: (await run({ executable: s.git, args: ['show', s.commit + ':notes.txt'], cwd: s.root, env: s.gitEnv })).stdout.text,
    added: (await run({ executable: s.git, args: ['show', s.commit + ':new.txt'], cwd: s.root, env: s.gitEnv })).stdout.text,
  }));
  assert.deepEqual([seen.paths.sort(), seen.parent, seen.notes, seen.added], [['new.txt', 'notes.txt'], head, 'edited\n', 'untracked\n']);
  assert.notEqual(seen.commit, head);
  assert.equal(await git(w.repo, ['rev-parse', 'HEAD']), head);
  assert.equal(await git(w.repo, ['status', '--porcelain=v1']), before);
});

test('an uncommitted file shaped like a secret stops the run before anything is sent', windowsOnly, async (t) => {
  const w = await world(t);
  writeFileSync(path.join(w.repo, '.env'), 'X=1\n');
  await assert.rejects(w.go(['node', '-e', '0']), (e) => e instanceof RunRefusal && e.exitCode === 2 && /\.env/.test(e.message));
  rmSync(path.join(w.repo, '.env'));
  writeFileSync(path.join(w.repo, 'config.txt'), 'token ghp_' + 'a'.repeat(36) + '\n');
  await assert.rejects(w.go(['node', '-e', '0']), (e) => e instanceof RunRefusal && /config\.txt/.test(e.message));
  assert.equal(existsSync(path.join(w.runner, 'project.git')), false, 'a refused run creates nothing on the runner');
});

test('a passing command exits 0 and its receipt carries the keys of the receipt shape this command inherited', windowsOnly, async (t) => {
  const w = await world(t);
  const done = await w.go(['node', '--test', 'passes.test.mjs']);
  assert.equal(done.exit, 0);
  const receipt = JSON.parse(readFileSync(done.receiptFile, 'utf8'));
  // The keys of the receipt shape this command inherited from the runner script it replaced; a reader of those receipts reads these (documented in docs/MACHINES.md).
  const wrapperKeys = ['tool', 'started_at', 'ended_at', 'seconds', 'worktree', 'head', 'commit', 'snapshot', 'kind', 'files', 'holder', 'concurrency', 'runner', 'phases', 'tests', 'pass', 'fail', 'cancelled', 'skipped', 'todo', 'duration_ms', 'exit_code', 'error', 'log'];
  assert.deepEqual(wrapperKeys.filter((k) => !(k in receipt)), []);
  assert.deepEqual(['host', 'machine', 'lane', 'versions'].filter((k) => !(k in receipt.runner)), []);
  assert.deepEqual(['snapshot_s', 'push_s', 'wait_s', 'prepare_s', 'run_s'].filter((k) => !(k in receipt.phases)), []);
  assert.deepEqual([receipt.exit_code, receipt.tests, receipt.pass, receipt.fail, receipt.runner.lane, receipt.error], [0, 1, 1, 0, 'L1', null]);
  assert.match(summaryLine(done), /^agenv run: passed, 1 passed, 0 failed, in [\d.]+ s on lane L1\. Receipt: /);
  assert.ok(existsSync(receipt.log), 'the full output is kept beside the receipt');
});

test('a receipt keeps every key path and value type of the inherited receipt shape, except the two named, and adds only the three named', windowsOnly, async (t) => {
  const w = await world(t);
  // A dirty worktree, so the receipt carries a snapshot object as the wrapper's did.
  writeFileSync(path.join(w.repo, 'notes.txt'), 'changed\n');
  const done = await w.go(['node', '--test', 'passes.test.mjs']);
  assert.equal(done.exit, 0);
  const shape = (value, at = '') => (value && typeof value === 'object' && !Array.isArray(value) ? Object.entries(value).flatMap(([k, v]) => shape(v, at ? at + '.' + k : k)) : [at + ':' + (value === null ? 'null' : Array.isArray(value) ? 'array' : typeof value)]);
  const fixture = JSON.parse(readFileSync(new URL('./fixtures/wrapper-receipt-keys.json', import.meta.url), 'utf8'));
  const mine = shape(JSON.parse(readFileSync(done.receiptFile, 'utf8')));
  const named = (list) => (key) => list.includes(key.split(':')[0]);
  assert.deepEqual(fixture.keys.filter((k) => !named(fixture.wrapperOnly)(k)).filter((k) => !mine.includes(k)), [], 'a key or value type the wrapper wrote is missing');
  assert.deepEqual(mine.filter((k) => !fixture.keys.includes(k)).map((k) => k.split(':')[0]).sort(), [...fixture.added].sort(), 'only the named keys are new');
});

test('a failing command exits 1 and a failing install step exits 70 with the reason in the receipt', windowsOnly, async (t) => {
  const w = await world(t);
  const failed = await w.go(['node', '-e', 'process.exit(1)']);
  assert.equal(failed.exit, 1);
  assert.match(summaryLine(failed), /stopped, the command failed/);
  const unprepared = await w.go(['node', '-e', '0'], { install: [['node', '-e', 'process.exit(3)']] });
  assert.equal(unprepared.exit, 70);
  assert.match(unprepared.receipt.error, /install step "node -e process\.exit\(3\)" failed \(exit 3\)/);
});

test('the counts in a receipt come from either report format of the test runner, the spec lines and the TAP lines', windowsOnly, async (t) => {
  const w = await world(t);
  // Node prints TAP when its output is not a terminal on some versions and the spec form on others, so a run reads whichever it is given.
  const spec = await w.go(['node', '-e', "console.log('\\u2139 tests 3\\n\\u2139 pass 2\\n\\u2139 fail 1\\n\\u2139 skipped 0'); process.exit(1)"]);
  const tap = await w.go(['node', '-e', "console.log('# tests 3\\n# pass 2\\n# fail 1\\n# skipped 0'); process.exit(1)"]);
  for (const done of [spec, tap]) assert.deepEqual([done.receipt.tests, done.receipt.pass, done.receipt.fail, done.receipt.skipped], [3, 2, 1, 0]);
});

test('a command past its time limit is stopped with exit 124', windowsOnly, async (t) => {
  const w = await world(t);
  const slow = await w.go(['node', '-e', 'setTimeout(() => {}, 60000)'], { timeoutMinutes: 0.03 });
  assert.equal(slow.exit, 124);
  assert.match(summaryLine(slow), /the time limit stopped the command/);
});

test('a run waits for a free lane and gives up with exit 75 when none comes free', windowsOnly, async (t) => {
  const w = await world(t);
  const lanes = path.join(w.runner, 'lanes');
  mkdirSync(lanes, { recursive: true });
  // Another process holds lane 1 the way a running job does: the file is open with no sharing until that process ends.
  const holder = spawn(process.execPath, ['-e', "const fs = require('fs'); fs.openSync(process.argv[1], fs.constants.O_RDWR | fs.constants.O_CREAT | 0x10000000); console.log('held'); setInterval(() => {}, 1000);", path.join(lanes, 'L1.lock')], { stdio: ['ignore', 'pipe', 'inherit'], windowsHide: true });
  await new Promise((resolve) => holder.stdout.once('data', resolve));
  try {
    const busy = await w.go(['node', '-e', '0'], { waitMinutes: 0.03 });
    assert.equal(busy.exit, 75);
    assert.match(summaryLine(busy), /no lane came free in time; see which are taken with agenv run --show/);
  } finally {
    // The lock file cannot be removed while the holder has it open, so the holder is gone before the folder is.
    holder.kill();
    await new Promise((resolve) => (holder.exitCode === null ? holder.once('exit', resolve) : resolve()));
  }
});

test('showing the lanes of a runner that has never run anything lists them free and creates nothing', windowsOnly, async (t) => {
  const w = await world(t);
  const lines = [];
  const shown = await showLanes({ transportFor: (name) => localTransport({ root: w.runner, repo: name }), root: w.runner, lanes: 2, onLine: (l) => lines.push(l) });
  assert.equal(shown.exit, 0, lines.join(''));
  assert.deepEqual(JSON.parse(lines.join('')).lanes.map((l) => l.state), ['free', 'free']);
  assert.equal(existsSync(w.runner), false, 'looking creates nothing on the machine');
});

test('a porcelain listing yields each path once, the old name of a rename included only as its new one', () => {
  assert.deepEqual(porcelainPaths(' M a.txt\0?? b c.txt\0R  new.txt\0old.txt\0'), ['a.txt', 'b c.txt', 'new.txt']);
});
