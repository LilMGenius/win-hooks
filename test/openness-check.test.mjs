import { test } from 'node:test';
import assert from 'node:assert/strict';
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { whichAll } from '../src/adapters.mjs';
import { run } from '../src/runtime.mjs';
import { compare, findingsIn, needleProblems } from '../scripts/openness-check.mjs';

// The product is meant to be installed by strangers, so no tracked file may carry one person's or one household's values. This check
// finds the shapes that give that away without naming anyone (a private-network address, a path into a local evidence folder) and,
// when the owner gives a needle file made from their own records, those exact values too. Older findings sit in a baseline of counts
// that may only shrink. Every address and name below is invented.
const CHECK = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'scripts', 'openness-check.mjs');
const [GIT] = await whichAll('git');

test('a private-network address and a local evidence path are found by shape, a documentation address is not', () => {
  const text = ['listen on 192.168.5.20', 'or 10.1.2.3 and 172.20.0.9', 'not 172.32.0.1 or 192.0.2.7 or 203.0.113.5 or 8.8.8.8', 'see .omo/evidence/x and also .omo\\evidence\\y', 'version 1.10.0.2', 'a tool config at ~/.omo/omo.jsonc is not evidence'].join('\n');
  assert.deepEqual(findingsIn(text).map((f) => f.rule + ':' + f.line), ['private-address:1', 'private-address:2', 'private-address:2', 'evidence-path:4', 'evidence-path:4']);
});

test('a count above the baseline fails, equal or lower passes and asks for the baseline to be lowered, and a new file fails', () => {
  const found = { 'a.txt': { 'private-address': 2 }, 'b.txt': { 'evidence-path': 1 } };
  assert.deepEqual(compare(found, { 'a.txt': { 'private-address': 2 }, 'b.txt': { 'evidence-path': 1 } }), { fail: [], lower: [] });
  assert.deepEqual(compare(found, { 'a.txt': { 'private-address': 3 }, 'b.txt': { 'evidence-path': 1 } }), { fail: [], lower: ['a.txt private-address 3 -> 2'] });
  assert.deepEqual(compare(found, { 'a.txt': { 'private-address': 1 }, 'b.txt': { 'evidence-path': 1 } }).fail, ['a.txt private-address 2 > baseline 1']);
  assert.deepEqual(compare(found, { 'a.txt': { 'private-address': 2 } }).fail, ['b.txt evidence-path 1 > baseline 0']);
});

test('a needle is reported by its label and the value is never printed', () => {
  const needles = [{ label: 'owner-handle', value: 'zorbleton', ci: true }, { label: 'home-host', value: 'BOX-\\d+', regex: true }];
  const problems = needleProblems([{ path: 'x.md', text: 'by ZORBLETON\nrunning on BOX-42\nclean' }], needles);
  assert.deepEqual(problems, ['x.md:1 owner-handle', 'x.md:2 home-host']);
  assert.ok(!problems.join(' ').toLowerCase().includes('zorbleton'));
  assert.throws(() => needleProblems([], [{ label: 'a', value: 'ab' }]), /three characters/);
});

test('the command reads a repository, fails on a new finding or a needle hit, and writes a baseline that makes the old ones pass', async (t) => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'agenv-openness-test-'));
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }));
  const git = async (...args) => assert.equal((await run({ executable: GIT, args, cwd: dir })).exit, 0, args.join(' '));
  // The script reads and writes the baseline beside itself, so the repository under test gets its own copy of it.
  const own = path.join(dir, 'scripts', 'openness-check.mjs');
  const baselineBefore = readFileSync(path.join(path.dirname(CHECK), 'openness-baseline.json'), 'utf8');
  t.after(() => assert.equal(readFileSync(path.join(path.dirname(CHECK), 'openness-baseline.json'), 'utf8'), baselineBefore, 'the repository baseline is not rewritten by a test'));
  const checkFrom = (cwd, ...args) => run({ executable: process.execPath, args: [own, ...args], cwd, timeoutMs: 60_000 });
  const check = (...args) => checkFrom(dir, ...args);
  await git('init', '--quiet');
  mkdirSync(path.join(dir, 'scripts'));
  copyFileSync(CHECK, own);
  writeFileSync(path.join(dir, 'notes.md'), 'clean\n');
  writeFileSync(path.join(dir, 'net.md'), 'a box at 192.168.9.9\n');
  await git('add', '-A');
  const first = await check();
  assert.equal(first.exit, 1);
  assert.match(first.stdout.text, /net\.md private-address 1 > baseline 0/);
  const caller = path.join(dir, 'caller');
  mkdirSync(caller);
  await git('-C', caller, 'init', '--quiet');
  const fromCaller = await checkFrom(caller);
  assert.equal(fromCaller.exit, 1, 'a clean caller checkout must not hide a finding in the product');
  assert.match(fromCaller.stdout.text, /net\.md private-address 1 > baseline 0/);
  assert.equal((await check('--write-baseline')).exit, 0);
  await git('add', 'scripts/openness-baseline.json');
  assert.equal((await check()).exit, 0);
  writeFileSync(path.join(dir, 'net.md'), 'a box at 192.168.9.9 and 10.4.4.4\n');
  assert.equal((await check()).exit, 1);
  writeFileSync(path.join(dir, 'net.md'), 'a box at 192.168.9.9\n');
  const needles = path.join(dir, 'needles.local.json');
  writeFileSync(needles, JSON.stringify([{ label: 'owner-handle', value: 'zorbleton', ci: true }]));
  writeFileSync(path.join(dir, 'notes.md'), 'by Zorbleton\n');
  const hit = await check('--needles', needles);
  assert.equal(hit.exit, 1);
  assert.match(hit.stdout.text, /notes\.md:1 owner-handle/);
  assert.ok(!hit.stdout.text.toLowerCase().includes('zorbleton'));
});
