import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { save } from '../src/commands/save.mjs';
import { neverSaved } from '../src/save.mjs';
import { publishSnapshot } from '../src/snapshot.mjs';
import { profileEntries, readProfileFiles } from '../src/profiles/files.mjs';
import { fakeCommand } from './fixtures/fake-manager.mjs';

// A stand-in gh: logs each call, knows one signed-in user, and hands out a local bare repository as
// the new remote, so S is created and pushed to without GitHub.
const GH = String.raw`
const fs = require('fs'); const a = process.argv.slice(2);
fs.appendFileSync(process.env.FAKE_LOG, JSON.stringify(a) + '\n');
if (a[0] === 'api') { console.log('someone'); process.exit(0); }
if (a[0] === 'repo' && a[1] === 'create') { if (a[2].endsWith('/.agenv') && process.env.FAKE_REFUSE_DOT) { console.error('name is invalid'); process.exit(1); } process.exit(0); }
if (a[0] === 'repo' && a[1] === 'view' && a.includes('.isEmpty')) { if (process.env.FAKE_EXISTING === a[2]) { console.log(process.env.FAKE_EXISTING_EMPTY || 'true'); process.exit(0); } console.error('Could not resolve to a Repository'); process.exit(1); }
if (a[0] === 'repo' && a[1] === 'view') { console.log(a.includes('.visibility') ? 'PRIVATE' : process.env.FAKE_REMOTE.replace(/\.git$/, '')); process.exit(0); }
process.exit(9);
`;

function machine(t, extra = {}) {
  const home = mkdtempSync(path.join(os.tmpdir(), 'agenv-snap-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const bin = path.join(home, 'bin');
  fakeCommand(bin, 'gh', GH);
  fakeCommand(bin, 'codex', 'console.log("codex-cli 0.166.0")');
  const remote = path.join(home, 'remote.git');
  execFileSync('git', ['init', '-q', '--bare', remote]);
  mkdirSync(path.join(home, '.codex'), { recursive: true });
  writeFileSync(path.join(home, '.codex', 'config.toml'), 'model = "x"\ncache = "' + path.join(home, 'cache').replaceAll('\\', '/') + '"\n');
  writeFileSync(path.join(home, '.npmrc'), '//registry.npmjs.org/:_authToken=npm_' + 'a'.repeat(36) + '\n');
  const gitDir = path.dirname(execFileSync(process.platform === 'win32' ? 'where.exe' : 'which', ['git'], { encoding: 'utf8' }).split(/\r?\n/)[0]);
  // MSYSTEM goes with the PATH it described: Git for Windows adds its own mingw64\bin and usr\bin to
  // PATH only while MSYSTEM is unset, so a run started from Git Bash kept MSYSTEM beside a PATH with
  // no sh.exe, and git.exe died (0xC0000005, no output) starting git-receive-pack for the push
  // (measured 2026-11-22 with git 2.55.0.windows.5).
  const base = Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^(PATH|AGENV_DATA_ROOT|MSYSTEM)$/i.test(k)));
  const env = { ...base, PATH: [bin, path.dirname(process.execPath), gitDir].join(path.delimiter), HOME: home, USERPROFILE: home, FAKE_LOG: path.join(home, 'gh.log'), FAKE_REMOTE: 'file://' + remote.replaceAll('\\', '/'), GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t', GIT_CONFIG_GLOBAL: path.join(home, 'gitconfig'), ...extra };
  writeFileSync(env.GIT_CONFIG_GLOBAL, '[commit]\n\tgpgsign = false\n[core]\n\thooksPath = hooks\n');
  const m = { home, env, platform: process.platform, arch: process.arch, stateRoot: path.join(home, 'state') };
  return { home, env, m, remote, calls: () => readFileSync(env.FAKE_LOG, 'utf8').trim().split('\n').map((l) => JSON.parse(l)) };
}

test('every profile file an adapter owns is optional, under configs/ or secrets/, and secret exactly under secrets/', () => {
  const table = readProfileFiles();
  for (const [id, v] of Object.entries(table)) for (const e of [...v.files, ...v.dirs]) { assert.equal(e.optional, true, id + ' ' + e.repo); assert.equal(neverSaved(e.live, e.repo), null, id + ' declares ' + e.live + ', which save refuses'); }
  const { files } = profileEntries(['codex', 'node']);
  assert.deepEqual(files.map((f) => f.repo), ['configs/codex/config.toml', 'configs/codex/lsp-client.json', 'configs/codex/lsp-runtime/null-lsp.mjs', 'configs/codex/lsp-runtime/package.json', 'configs/codex/lsp-runtime/pses-stdio.ps1', 'configs/codex/lsp-runtime/tsdk/typescript.js', 'configs/codex/lsp-runtime/unversion-diagnostics.mjs', 'secrets/npm/.npmrc']);
});

test('save --create makes the private snapshot repository under snapshotDefaults, saves with secrets left out, and pushes after approval', { timeout: 60_000 }, async (t) => {
  const w = machine(t);
  const missing = await save({}, w.m);
  assert.deepEqual([missing.exitCode, missing.error], [2, 'no-snapshot'], 'without --create nothing is made');
  const preview = await save({ create: true }, w.m);
  assert.equal(preview.exitCode, 3, preview.lines?.join('\n'));
  assert.deepEqual([preview.snapshot.created, preview.snapshot.dataRoot, preview.snapshot.visibility], [true, path.join(w.home, '.agenv'), 'private']);
  const created = w.calls().find((c) => c[0] === 'repo' && c[1] === 'create');
  assert.deepEqual(created.slice(2, 4), ['someone/.agenv', '--private']);
  const manifest = JSON.parse(readFileSync(path.join(w.home, '.agenv', 'manifest.json'), 'utf8'));
  // Only tools that run here at a known version; an app found in a system folder may join them.
  // A fake node script would be the interpreter its own shebang starts on POSIX, so only codex is faked.
  assert.ok(manifest.tools.every((x) => x.version) && manifest.tools.some((x) => x.id === 'codex') && !manifest.tools.some((x) => x.id === 'gh'), JSON.stringify(manifest.tools));
  assert.deepEqual(preview.preview.authRequirements.map((a) => a.repo), ['secrets/npm/.npmrc'], 'the npm token is a sign-in to repeat, not a saved file');
  const done = await save({ approve: preview.preview.digest }, w.m);
  assert.equal(done.exitCode, 0, done.lines?.join('\n'));
  const files = execFileSync('git', ['--git-dir', w.remote, 'ls-tree', '-r', '--name-only', 'main'], { encoding: 'utf8' }).trim().split('\n');
  assert.ok(files.includes('configs/codex/config.toml') && files.includes('manifest.json'), files.join(' '));
  assert.equal(execFileSync('git', ['--git-dir', w.remote, 'show', 'main:.gitignore'], { encoding: 'utf8' }), '*.local*\n', 'a new snapshot ignores local-only records');
  assert.ok(!files.some((f) => f.startsWith('secrets/')), 'no secret reached S');
  const saved = execFileSync('git', ['--git-dir', w.remote, 'show', 'main:configs/codex/config.toml'], { encoding: 'utf8' });
  assert.ok(!saved.includes(w.home.replaceAll('\\', '/')), 'the home path is tokenized');
});

test('a name GitHub refuses falls back to the configured fallback', { timeout: 60_000 }, async (t) => {
  const w = machine(t, { FAKE_REFUSE_DOT: '1' });
  await save({ create: true }, w.m);
  assert.deepEqual(w.calls().filter((c) => c[1] === 'create').map((c) => c[2]), ['someone/.agenv', 'someone/dotagenv']);
});


test('an empty repository an interrupted --create left is reused, and one with history is never overwritten', { timeout: 60_000 }, async (t) => {
  const w = machine(t, { FAKE_EXISTING: 'someone/.agenv' });
  const r = await save({ create: true }, w.m);
  assert.equal(r.snapshot.repository, 'someone/.agenv');
  assert.ok(!w.calls().some((c) => c[1] === 'create'), 'nothing new was created');
  const full = machine(t, { FAKE_EXISTING: 'someone/.agenv', FAKE_EXISTING_EMPTY: 'false' });
  const refused = await save({ create: true }, full.m);
  assert.equal(refused.error, 'exists');
});

test('a git that dies without printing anything is reported by its exit code', { timeout: 60_000 }, async (t) => {
  const w = machine(t);
  fakeCommand(path.join(w.home, 'bin'), 'git', 'process.exit(7)');
  await assert.rejects(publishSnapshot(w.home, w.m, ['configs/codex/config.toml']), { code: 'git-failed', message: 'git add failed: no output, exit 7' });
});

