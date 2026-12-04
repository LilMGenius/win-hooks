// runner-skills reads the profile's skill sources and plans a runner sync without reaching a runner: --dry-run names each source with
// the commit its origin/main holds and its skill count, the plugin skills from this machine's cache, and exits 2 on a usage error.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';

const SCRIPT = path.resolve(import.meta.dirname, '../scripts/runner-skills.mjs');
const git = (cwd, ...args) => spawnSync('git', args, { cwd, encoding: 'utf8', windowsHide: true });
const run = (args, env = {}) => spawnSync(process.execPath, [SCRIPT, ...args], { encoding: 'utf8', windowsHide: true, env: { ...process.env, ...env } });

function checkout(root, name, skills) {
  const repo = path.join(root, name);
  for (const s of skills) { mkdirSync(path.join(repo, 'skills', s), { recursive: true }); writeFileSync(path.join(repo, 'skills', s, 'SKILL.md'), '---\nname: ' + s + '\n---\n'); }
  git(repo, 'init', '-q'); git(repo, 'add', '.');
  git(repo, '-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'commit.gpgsign=false', 'commit', '-q', '-m', 'skills');
  git(repo, 'update-ref', 'refs/remotes/origin/main', 'HEAD');
  return path.join(repo, 'skills');
}

test('a dry run plans every profile source at its origin/main, leaves an excluded checkout out and touches no runner', (t) => {
  const root = mkdtempSync(path.join(os.tmpdir(), 'agenv-runner-skills-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const a = checkout(root, 'alpha', ['one', 'two']), b = checkout(root, 'beta', ['three']), c = checkout(root, 'gamma', ['four']);
  mkdirSync(path.join(root, 'profile'));
  writeFileSync(path.join(root, 'profile', 'manifest.json'), JSON.stringify({ skillLinks: { sources: [a, b, c] } }));
  const r = run(['--host', 'runner-a', '--root', 'C:/runner', '--exclude', 'gamma', '--data-root', path.join(root, 'profile'), '--dry-run']);
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /sources alpha@[0-9a-f]{9} 2, beta@[0-9a-f]{9} 1 \| plugins none/);
  assert.doesNotMatch(r.stdout, /gamma/, 'an excluded checkout is not planned');
  assert.match(r.stdout, /dry run: would sync 3 skills to runner-a/);
});

test('a checkout with no origin/main, a missing host or root and a malformed plugin are usage errors', (t) => {
  const root = mkdtempSync(path.join(os.tmpdir(), 'agenv-runner-skills-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const a = checkout(root, 'alpha', ['one']);
  git(path.join(root, 'alpha'), 'update-ref', '-d', 'refs/remotes/origin/main');
  const noMain = run(['--host', 'runner-a', '--root', 'C:/runner', '--source', a, '--dry-run']);
  assert.equal(noMain.status, 2);
  assert.match(noMain.stderr, /no origin\/main/);
  assert.equal(run(['--root', 'C:/runner', '--source', a, '--dry-run']).status, 2);
  assert.equal(run(['--host', 'runner-a', '--source', a, '--dry-run']).status, 2);
  assert.equal(run(['--host', 'runner-a', '--root', 'C:/runner', '--source', a, '--plugin', 'no-slash', '--dry-run']).status, 2);
});

test('a plugin skill missing from this machine\'s plugin cache fails the dry run', (t) => {
  const root = mkdtempSync(path.join(os.tmpdir(), 'agenv-runner-skills-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const a = checkout(root, 'alpha', ['one']);
  const fakeHome = path.join(root, 'home');
  mkdirSync(path.join(fakeHome, '.codex', 'plugins', 'cache', 'market', 'tool', '1.2.0', 'skills', 'helper'), { recursive: true });
  writeFileSync(path.join(fakeHome, '.codex', 'plugins', 'cache', 'market', 'tool', '1.2.0', 'skills', 'helper', 'SKILL.md'), '---\nname: helper\n---\n');
  const env = { USERPROFILE: fakeHome, HOME: fakeHome };
  const ok = run(['--host', 'runner-a', '--root', 'C:/runner', '--source', a, '--plugin', 'tool/helper', '--dry-run'], env);
  assert.equal(ok.status, 0, ok.stderr);
  assert.match(ok.stdout, /plugins tool:helper@1\.2\.0/);
  const missing = run(['--host', 'runner-a', '--root', 'C:/runner', '--source', a, '--plugin', 'tool/absent', '--dry-run'], env);
  assert.equal(missing.status, 1);
  assert.match(missing.stdout, /tool:absent \(not in the plugin cache here\)/);

  const pluginOnly = run(['--host', 'runner-a', '--root', 'C:/runner', '--no-sources', '--data-root', path.join(root, 'no profile'), '--plugin', 'tool/helper', '--dry-run'], env);
  assert.equal(pluginOnly.status, 0, pluginOnly.stderr);
  assert.match(pluginOnly.stdout, /sources\s+\| plugins tool:helper@1\.2\.0/);
  assert.match(pluginOnly.stdout, /dry run: would sync 1 skills to runner-a/);
  const conflicting = run(['--host', 'runner-a', '--root', 'C:/runner', '--source', a, '--no-sources', '--dry-run'], env);
  assert.equal(conflicting.status, 2);
  assert.match(conflicting.stderr, /mutually exclusive/);
});

