import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { whichAll } from '../src/adapters.mjs';
import { run } from '../src/runtime.mjs';
import { machine } from '../src/commands/context.mjs';
import { ignoredCommand } from '../src/commands/ignored.mjs';
import { DEFAULT_CLASSES, globToRegExp, classOf } from '../src/ignored/classes.mjs';
import { scanRoots } from '../src/ignored/scan.mjs';

// agenv ignored copies the ignored files a person chose by class (ledgers, evidence, notes) into their private profile and back.
// Every repository, file and value here is invented; the "network" is the absence of any: the module imports none.
const [GIT] = await whichAll('git');
const sha = (text) => createHash('sha256').update(text).digest('hex');
const git = async (cwd, ...args) => assert.equal((await run({ executable: GIT, args, cwd, timeoutMs: 60_000 })).exit, 0, args.join(' '));

function put(base, rel, text) {
  const file = path.join(base, rel);
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, text);
}

async function world(t) {
  const base = mkdtempSync(path.join(os.tmpdir(), 'agenv-ignored-test-'));
  t.after(() => rmSync(base, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }));
  const root = path.join(base, 'work');
  const alpha = path.join(root, 'alpha');
  mkdirSync(alpha, { recursive: true });
  await git(alpha, 'init', '--quiet');
  put(alpha, '.gitignore', 'TODO*.md\nevidence/\nnotes/\nnode_modules/\ndist/\n.env\n');
  put(alpha, 'README.md', 'tracked\n');
  put(alpha, 'TODO.mine.md', 'ledger one\n');
  put(alpha, 'evidence/run1/log.txt', 'evidence one\n');
  put(alpha, 'notes/ideas.md', 'note one\n');
  put(alpha, 'notes/token.pem', 'x\n');
  put(alpha, 'notes/leaky.md', 'AKIA' + 'ABCDEFGHIJKLMNOP' + '\n');
  put(alpha, 'notes/blob.bin', 'a\0b');
  put(alpha, 'notes/huge.md', 'x'.repeat(2 * 1024 * 1024 + 1));
  put(alpha, 'node_modules/pkg/NOTES.md', 'dependency\n');
  put(alpha, 'dist/NOTES.md', 'build output\n');
  put(alpha, '.env', 'A=1\n');
  await git(alpha, 'add', '.gitignore', 'README.md');
  const beta = path.join(root, 'group', 'beta');
  mkdirSync(beta, { recursive: true });
  await git(beta, 'init', '--quiet');
  put(beta, '.gitignore', 'TODO*.md\n');
  put(beta, 'TODO.b.md', 'ledger two\n');
  const profile = path.join(base, 'profile');
  mkdirSync(profile);
  put(profile, 'manifest.json', '{}\n');
  const env = { ...process.env, AGENV_STATE_ROOT: path.join(base, 'state') };
  const m = { ...machine({ 'state-root': path.join(base, 'state') }, env), remoteOf: async () => ({ repository: 'example/profile', visibility: 'private' }) };
  const go = (values, over = {}) => ignoredCommand({ root: [root], 'data-root': profile, ...values }, { ...m, ...over });
  return { base, root, alpha, beta, profile, go, m };
}

test('a pattern with no slash matches a name at any depth, ** crosses folders and * does not', () => {
  assert.equal(globToRegExp('TODO*.md').test('a/b/TODO.x.md'), true);
  assert.equal(globToRegExp('TODO*.md').test('a/MYTODO.md'), false);
  assert.equal(globToRegExp('evidence/**').test('evidence/a/b.txt'), true);
  assert.equal(globToRegExp('evidence/**').test('x/evidence/a.txt'), false);
  assert.equal(globToRegExp('**/evidence/**').test('x/y/evidence/a.txt'), true);
  assert.equal(globToRegExp('notes/*.md').test('notes/a/b.md'), false);
  assert.deepEqual(classOf('notes/ideas.md', DEFAULT_CLASSES), 'notes');
  assert.equal(classOf('src/main.js', DEFAULT_CLASSES), null);
});

test('the scan lists only ignored files of a chosen class, and says why it left the others out', async (t) => {
  const w = await world(t);
  const found = await scanRoots({ roots: [w.root], classes: DEFAULT_CLASSES });
  assert.deepEqual(found.files.map((f) => f.repo + ':' + f.file + ':' + f.class), ['alpha:TODO.mine.md:ledger', 'alpha:evidence/run1/log.txt:evidence', 'alpha:notes/ideas.md:notes', 'group/beta:TODO.b.md:ledger'].sort((a, b) => a.localeCompare(b)));
  assert.deepEqual(found.left, { dependencyOrBuild: 2, secretShaped: 2, notText: 1, tooLarge: 1 });
  assert.deepEqual(found.repos, ['alpha', 'group/beta']);
  assert.equal((await scanRoots({ roots: [w.root], classes: { ledger: DEFAULT_CLASSES.ledger } })).files.length, 2);
});

test('a preview changes nothing, the digest copies exactly that, and a second run has nothing to do', async (t) => {
  const w = await world(t);
  const first = await w.go({});
  assert.equal(first.exitCode, 3);
  assert.equal(existsSync(path.join(w.profile, 'ignored')), false, 'a preview writes nothing');
  assert.match(first.lines.join('\n'), /add alpha\/TODO\.mine\.md \(ledger\)/);
  const wrong = await w.go({ approve: 'not-the-digest' });
  assert.equal(wrong.exitCode, 3);
  assert.equal(existsSync(path.join(w.profile, 'ignored')), false);
  const done = await w.go({ approve: first.preview.digest });
  assert.equal(done.exitCode, 0, done.lines.join('\n'));
  assert.equal(readFileSync(path.join(w.profile, 'ignored', 'alpha', 'TODO.mine.md'), 'utf8'), 'ledger one\n');
  assert.equal(readFileSync(path.join(w.profile, 'ignored', 'group', 'beta', 'TODO.b.md'), 'utf8'), 'ledger two\n');
  const manifest = JSON.parse(readFileSync(path.join(w.profile, 'ignored', 'manifest.json'), 'utf8'));
  assert.deepEqual(manifest.files.find((f) => f.path === 'alpha/TODO.mine.md'), { path: 'alpha/TODO.mine.md', class: 'ledger', bytes: 11, sha256: sha('ledger one\n') });
  assert.ok(!JSON.stringify(manifest).includes(w.base.replaceAll('\\', '\\\\')), 'no absolute path of this machine is recorded');
  assert.equal(existsSync(path.join(w.profile, 'ignored', 'alpha', 'node_modules')), false);
  assert.equal(existsSync(path.join(w.profile, 'ignored', 'alpha', 'notes', 'leaky.md')), false);
  const again = await w.go({});
  assert.equal(again.exitCode, 0);
  assert.match(again.lines.join('\n'), /nothing to copy/);
  put(w.alpha, 'TODO.mine.md', 'ledger one, edited\n');
  const changed = await w.go({});
  assert.match(changed.lines.join('\n'), /update alpha\/TODO\.mine\.md/);
  assert.equal(changed.exitCode, 3);
});

test('a profile whose remote is not private, or has none, receives nothing', async (t) => {
  const w = await world(t);
  const preview = await w.go({});
  for (const remote of [{ repository: 'example/profile', visibility: 'public' }, { repository: null, visibility: null }]) {
    const refused = await w.go({ approve: preview.preview.digest }, { remoteOf: async () => remote });
    assert.equal(refused.exitCode, 5);
    assert.match(refused.lines.join('\n'), /private/);
    assert.equal(existsSync(path.join(w.profile, 'ignored')), false);
  }
});

test('restore puts back what is missing, leaves a differing file alone and reports it', async (t) => {
  const w = await world(t);
  const first = await w.go({});
  await w.go({ approve: first.preview.digest });
  rmSync(w.alpha, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  mkdirSync(w.alpha, { recursive: true });
  await git(w.alpha, 'init', '--quiet');
  put(w.beta, 'TODO.b.md', 'a newer ledger two\n');
  const plan = await w.go({ restore: true });
  assert.equal(plan.exitCode, 3);
  assert.match(plan.lines.join('\n'), /restore alpha\/TODO\.mine\.md/);
  assert.match(plan.lines.join('\n'), /keep group\/beta\/TODO\.b\.md: this machine has a different file/);
  const done = await w.go({ restore: true, approve: plan.preview.digest });
  assert.equal(done.exitCode, 0, done.lines.join('\n'));
  assert.equal(readFileSync(path.join(w.alpha, 'TODO.mine.md'), 'utf8'), 'ledger one\n');
  assert.equal(readFileSync(path.join(w.alpha, 'evidence', 'run1', 'log.txt'), 'utf8'), 'evidence one\n');
  assert.equal(readFileSync(path.join(w.beta, 'TODO.b.md'), 'utf8'), 'a newer ledger two\n');
});

test('--class narrows the classes, and a long plan shows its first lines and a count per class while the digest covers all of it', async (t) => {
  const w = await world(t);
  const only = await w.go({ class: 'ledger' });
  assert.deepEqual(only.preview.actions.map((a) => a.class), ['ledger', 'ledger']);
  await assert.rejects(w.go({ class: 'memos' }), /No class named memos/);
  for (let i = 0; i < 45; i++) put(w.alpha, 'TODO.bulk' + String(i).padStart(2, '0') + '.md', 'x' + i + '\n');
  const long = await w.go({ class: 'ledger' });
  assert.equal(long.preview.actions.length, 47);
  assert.equal(long.lines.filter((l) => l.startsWith('add ')).length, 40);
  assert.match(long.lines.join('\n'), /\.\.\. and 7 more; in all 47 \(47 ledger\)/);
  assert.match(long.next, /--class ledger/);
});

test('a classes file replaces the defaults, and two roots that would share a repository path are refused', async (t) => {
  const w = await world(t);
  const classes = path.join(w.base, 'classes.json');
  writeFileSync(classes, JSON.stringify({ memos: ['notes/*.md'] }));
  const out = await w.go({ classes });
  assert.match(out.lines.join('\n'), /add alpha\/notes\/ideas\.md \(memos\)/);
  assert.ok(!out.lines.join('\n').includes('TODO'));
  writeFileSync(classes, '{"a": "not a list"}');
  await assert.rejects(w.go({ classes }), /list of patterns/);
  const twin = path.join(w.base, 'twin');
  mkdirSync(path.join(twin, 'alpha'), { recursive: true });
  await git(path.join(twin, 'alpha'), 'init', '--quiet');
  await assert.rejects(w.go({ root: [w.root, twin] }), /both hold alpha/);
});
