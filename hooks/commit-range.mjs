#!/usr/bin/env node
// Adapted from an earlier private commit-range script: retain its range and push
// fallback rules, resolving the canonical hook beside this installed file instead.
// A push checks only the commits no other origin ref held: a merge brings history whose messages
// were already pushed, and often quoted by SHA, so rewriting them to pass a later form is not an option.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

const HOOK = path.resolve(import.meta.dirname, 'commit-msg');
const ZEROS = /^0+$/;

const git = (...args) => spawnSync('git', args, { encoding: 'utf8' });
const out = (...args) => { const r = git(...args); return r.status === 0 ? r.stdout.trim() : null; };

// The commits a push added, as a rev-list argument list. before is github.event.before.
export function pushRange(before, sha) {
  if (!before || ZEROS.test(before)) return [sha, '-1'];
  const known = () => git('cat-file', '-e', before + '^{commit}').status === 0;
  if (!known()) git('fetch', '--no-tags', 'origin', before);
  if (!known()) return [sha, '-1'];
  if (git('merge-base', '--is-ancestor', before, sha).status === 0) return [before + '..' + sha];
  const base = out('merge-base', before, sha);
  return base ? [base + '..' + sha] : [sha, '-1'];
}

// rev-list exclusions for every origin branch and tag other than the pushed ref (github.ref in CI),
// so commits another ref already held leave the range. CI checks out with fetch-depth 0, which fetches
// every branch and tag. Known gap: a commit pushed to two refs at once sits on the other ref in both
// runs and neither checks it; pushing the second ref after the first run has read its refs closes it.
export function alreadyOnOrigin(ref) {
  const own = ref && ref.startsWith('refs/heads/') ? 'refs/remotes/origin/' + ref.slice('refs/heads/'.length) : ref;
  const r = git('for-each-ref', '--format=%(refname)', 'refs/remotes/origin', 'refs/tags');
  if (r.status !== 0) throw new Error('git for-each-ref failed: ' + r.stderr.trim());
  const refs = r.stdout.split('\n').filter((name) => name && name !== own && name !== 'refs/remotes/origin/HEAD');
  return refs.length ? ['--not', ...refs] : [];
}

// 0 when the hook accepts the message file, else the hook's own words.
export function hookVerdict(file) {
  const r = spawnSync('sh', [HOOK, file], { encoding: 'utf8' });
  return r.status === 0 ? null : (r.stdout + r.stderr).trim() || 'the hook exited ' + r.status;
}

export function checkCommits(revArgs) {
  const list = git('rev-list', '--reverse', ...revArgs);
  if (list.status !== 0) throw new Error('git rev-list ' + revArgs.join(' ') + ' failed: ' + list.stderr.trim());
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'commit-range-'));
  const failures = [];
  const shas = list.stdout.split('\n').filter(Boolean);
  try {
    for (const sha of shas) {
      const file = path.join(dir, sha);
      fs.writeFileSync(file, git('log', '-1', '--format=%B', sha).stdout);
      const why = hookVerdict(file);
      if (why) failures.push({ sha, why });
    }
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  return { checked: shas.length, failures };
}

// A merge of a branch already on origin plus one new commit: only the new commit's long subject fails.
// A git hook runs with GIT_DIR and GIT_INDEX_FILE pointing at the caller's repository, so they are cleared
// first; measured 2026-10-31, pre-commit ran this selftest and its scratch commit landed on the caller's branch.
function selftest() {
  for (const key of Object.keys(process.env)) if (key.startsWith('GIT_')) delete process.env[key];
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'commit-range-selftest-'));
  const home = process.cwd();
  const run = (cwd, ...args) => {
    const r = spawnSync('git', ['-c', 'user.name=selftest', '-c', 'user.email=selftest@example.com', '-c', 'commit.gpgsign=false', '-c', 'core.hooksPath=' + dir, ...args], { cwd, encoding: 'utf8' });
    if (r.status !== 0) throw new Error('git ' + args.join(' ') + ': ' + r.stderr.trim());
    return r.stdout.trim();
  };
  const long = (type) => type + '(selftest): ' + 'a subject that runs well past the seventy-two character cap'.padEnd(70, '.') + ' end';
  try {
    const origin = path.join(dir, 'origin.git'), work = path.join(dir, 'work'), ci = path.join(dir, 'ci');
    run(dir, 'init', '-q', '--bare', '-b', 'main', origin);
    run(dir, 'clone', '-q', origin, work);
    run(work, 'commit', '-q', '--allow-empty', '-m', 'chore(selftest): the base commit had no history');
    run(work, 'push', '-q', 'origin', 'main');
    const before = run(work, 'rev-parse', 'HEAD');
    run(work, 'switch', '-q', '-c', 'topic');
    run(work, 'commit', '-q', '--allow-empty', '-m', long('docs'));
    run(work, 'push', '-q', 'origin', 'topic');
    run(work, 'switch', '-q', 'main');
    run(work, 'merge', '-q', '--no-ff', '-m', "Merge branch 'topic'", 'topic');
    run(work, 'commit', '-q', '--allow-empty', '-m', long('fix'));
    const sha = run(work, 'rev-parse', 'HEAD');
    run(work, 'push', '-q', 'origin', 'main');
    run(dir, 'clone', '-q', origin, ci);
    process.chdir(ci);
    const all = checkCommits(pushRange(before, sha));
    const fresh = checkCommits([...pushRange(before, sha), ...alreadyOnOrigin('refs/heads/main')]);
    const ok = all.failures.length === 2 && fresh.checked === 2 && fresh.failures.length === 1 && fresh.failures[0].sha === sha;
    console.log(ok
      ? 'selftest ok: the merged branch commit already on origin is skipped and the new long subject still fails'
      : 'selftest FAILED ' + JSON.stringify({ all, fresh, sha }));
    return ok ? 0 : 1;
  } finally {
    process.chdir(home);
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

function main(argv) {
  const [mode, a, b] = argv;
  if (mode === '--selftest') return selftest();
  if (mode === '--message') {
    const why = hookVerdict(a);
    if (why) { console.log(why); return 1; }
    console.log('message ok');
    return 0;
  }
  const revArgs = mode === '--pr' ? [a + '..' + b] : mode === '--push' ? [...pushRange(a, b), ...alreadyOnOrigin(process.env.GITHUB_REF)] : mode && !mode.startsWith('--') ? [mode] : null;
  if (!revArgs) { console.error('usage: commit-range.mjs <range> | --pr <base> <head> | --push <before> <sha> | --message <file> | --selftest'); return 2; }
  const { checked, failures } = checkCommits(revArgs);
  for (const f of failures) console.log('FAIL ' + f.sha.slice(0, 12) + '\n' + f.why.replace(/^/gm, '  '));
  console.log('checked ' + checked + ' commit' + (checked === 1 ? '' : 's') + ', ' + failures.length + ' failed');
  return failures.length ? 1 : 0;
}

if (path.resolve(process.argv[1] ?? '') === import.meta.filename) process.exitCode = main(process.argv.slice(2));
