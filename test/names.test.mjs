import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { cpSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { retiredNames } from '../tools/names/renamechk.mjs';

test('names gate rejects tracked text, folder and binary file names independently', t => {
  const cwd = mkdtempSync(join(tmpdir(), 'names-'));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const git = (...args) => execFileSync('git', args, { cwd });
  git('init', '-q');
  mkdirSync(join(cwd, 'docs'));
  cpSync(new URL('../docs/NAMES.md', import.meta.url), join(cwd, 'docs/NAMES.md'));
  cpSync(new URL('../tools/names/', import.meta.url), join(cwd, 'tools/names'), { recursive: true });
  const [old] = retiredNames(readFileSync(join(cwd, 'docs/NAMES.md'), 'utf8'));
  const check = (status, expected) => {
    git('add', '-A');
    const r = spawnSync(process.execPath, ['tools/names/check.mjs'], { cwd, encoding: 'utf8' });
    assert.equal(r.status, status, r.stderr + r.stdout);
    assert.ok(r.stdout.includes(expected), r.stdout);
    t.diagnostic(r.stdout.trim());
  };
  writeFileSync(join(cwd, 'note.txt'), old);
  check(1, `note.txt:1: retired name ${old}`);
  writeFileSync(join(cwd, 'note.txt'), 'current');
  mkdirSync(join(cwd, old));
  writeFileSync(join(cwd, old, 'image.bin'), Buffer.from([0]));
  check(1, `${old}/image.bin: retired name ${old} in the path`);
  renameSync(join(cwd, old, 'image.bin'), join(cwd, `${old}.bin`));
  check(1, `${old}.bin: retired name ${old} in the path`);
  renameSync(join(cwd, `${old}.bin`), join(cwd, 'current.bin'));
  check(0, 'tracked paths, clean');
});
