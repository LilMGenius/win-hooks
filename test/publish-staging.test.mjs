import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { machine } from '../src/commands/context.mjs';
import { publishSnapshot } from '../src/snapshot.mjs';

const git = (cwd, ...args) => execFileSync('git', args, { cwd, encoding: 'utf8' });

// A file the person keeps in the snapshot checkout untracked (identity.local.json) is never
// committed by a save; a save once staged the whole checkout with git add -A.
test('publishing a save stages only the paths it wrote and the manifest', async (t) => {
  const root = mkdtempSync(path.join(os.tmpdir(), 'agenv-publish-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const remote = path.join(root, 'remote.git');
  const dir = path.join(root, 'checkout');
  execFileSync('git', ['init', '-q', '--bare', '-b', 'main', remote]);
  execFileSync('git', ['init', '-q', '-b', 'main', dir]);
  for (const [k, v] of [['commit.gpgsign', 'false'], ['user.name', 't'], ['user.email', 't@example.invalid']]) git(dir, 'config', k, v);
  git(dir, 'remote', 'add', 'origin', remote);
  writeFileSync(path.join(dir, 'manifest.json'), '{}\n');
  writeFileSync(path.join(dir, '.gitignore'), '*.local*\n');
  writeFileSync(path.join(dir, 'settings.json'), '{}\n');
  writeFileSync(path.join(dir, 'notes.txt'), 'private\n');
  await publishSnapshot(dir, machine({}, process.env), ['settings.json']);
  assert.deepEqual(git(dir, 'ls-files').trim().split('\n'), ['.gitignore', 'manifest.json', 'settings.json']);
});
