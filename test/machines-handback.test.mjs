import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { main } from '../bin/agenv.mjs';
import { whichAll } from '../src/adapters.mjs';
import { run } from '../src/runtime.mjs';
import { handbackRef, sessionState } from '../src/machines/handback.mjs';

// A write session on another machine leaves its work as commits on a branch of its own clone; agenv machine fetch brings that branch
// home by the full commit id the session reported, and changes nothing else. Both clones here are folders of this machine.
const [GIT] = await whichAll('git');
const ENV = { ...process.env, AGENV_STATE_ROOT: path.join(os.tmpdir(), 'agenv-handback-test-unused') };
const git = async (cwd, args) => {
  const r = await run({ executable: GIT, args, cwd, timeoutMs: 60_000 });
  assert.equal(r.exit, 0, args.join(' ') + ': ' + r.stderr.text);
  return r.stdout.text.trim();
};
async function world(t) {
  const base = mkdtempSync(path.join(os.tmpdir(), 'agenv-handback-test-'));
  t.after(() => rmSync(base, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }));
  const init = async (name) => {
    const dir = path.join(base, name);
    mkdirSync(dir);
    await git(dir, ['init', '--quiet', '-b', 'main']);
    await git(dir, ['config', 'user.name', 'tester']);
    await git(dir, ['config', 'user.email', 'tester@example.invalid']);
    await git(dir, ['config', 'commit.gpgsign', 'false']);
    return dir;
  };
  const home = await init('home');
  writeFileSync(path.join(home, 'a.txt'), 'one\n');
  await git(home, ['add', '-A']);
  await git(home, ['commit', '--quiet', '-m', 'base']);
  const session = path.join(base, 'session');
  await git(base, ['clone', '--quiet', home, session]);
  await git(session, ['config', 'user.name', 'worker']);
  await git(session, ['config', 'user.email', 'worker@example.invalid']);
  await git(session, ['config', 'commit.gpgsign', 'false']);
  await git(session, ['switch', '--quiet', '-c', 'work/one']);
  writeFileSync(path.join(session, 'a.txt'), 'two\n');
  await git(session, ['commit', '--quiet', '-am', 'change a']);
  return { home, session, sha: await git(session, ['rev-parse', 'HEAD']), baseSha: await git(home, ['rev-parse', 'HEAD']) };
}
const fetchArgs = (w, extra = []) => ['machine', 'fetch', '--host', 'local', '--from', w.session, '--branch', 'work/one', '--repo', w.home, ...extra];

test('the last line of a session\'s status file says whether it is done, blocked or still open', () => {
  assert.equal(sessionState('did a\nDONE unit-1 0123456789abcdef0123456789abcdef01234567\n').state, 'done');
  assert.equal(sessionState('did a\nDONE unit-1 0123456789abcdef0123456789abcdef01234567\n').tip, '0123456789abcdef0123456789abcdef01234567');
  assert.equal(sessionState('x\nBLOCKED unit-1 the suite cannot run\n\n').state, 'blocked');
  assert.equal(sessionState('DONE earlier\nstill working on b\n').state, 'open', 'only the last line counts');
  assert.equal(sessionState('').state, 'open');
});

test('fetch brings the branch home by its full commit id into its own ref and leaves the branch, the files and the index alone', async (t) => {
  const w = await world(t);
  const out = await main(fetchArgs(w, ['--sha', w.sha]), ENV);
  assert.equal(out.exitCode, 0, out.text);
  assert.equal(await git(w.home, ['rev-parse', handbackRef(w.sha)]), w.sha);
  assert.equal(await git(w.home, ['rev-parse', 'HEAD']), w.baseSha);
  assert.equal(await git(w.home, ['status', '--porcelain']), '');
  assert.match(out.text, /1 commit/);
  assert.match(out.text, /Nothing was checked out, merged or signed/);
});

test('fetch refuses a short or named commit, and a branch that has moved past the commit the session reported', async (t) => {
  const w = await world(t);
  assert.equal((await main(fetchArgs(w, ['--sha', w.sha.slice(0, 12)]), ENV)).exitCode, 2, 'a short id is not a full one');
  assert.equal((await main(fetchArgs(w, ['--sha', 'work/one']), ENV)).exitCode, 2, 'a branch name is not a commit id');
  writeFileSync(path.join(w.session, 'a.txt'), 'three\n');
  await git(w.session, ['commit', '--quiet', '-am', 'later']);
  const moved = await main(fetchArgs(w, ['--sha', w.sha]), ENV);
  assert.notEqual(moved.exitCode, 0);
  assert.match(moved.text, /moved|differs/i);
  const refs = await git(w.home, ['for-each-ref', 'refs/agenv']);
  assert.equal(refs, '', 'a refused fetch leaves no ref behind');
});
