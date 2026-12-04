import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

test('a missing remote skill fails until the source catches up', () => {
  const base = mkdtempSync(path.join(os.tmpdir(), 'skill-source-'));
  const env = { ...process.env };
  for (const key of Object.keys(env)) if (key.startsWith('GIT_')) delete env[key];
  const run = (cwd, ...args) => execFileSync('git', args, { cwd, env, encoding: 'utf8', windowsHide: true, stdio: 'pipe' });
  const tool = fileURLToPath(new URL('../scripts/verify-skill-sources.mjs', import.meta.url));
  try {
    run(base, 'init', '--bare', '-b', 'main', 'remote.git');
    run(base, 'clone', 'remote.git', 'writer');
    const writer = path.join(base, 'writer');
    run(writer, 'config', 'user.name', 'Test'); run(writer, 'config', 'user.email', 'test@example.invalid'); run(writer, 'config', 'commit.gpgsign', 'false');
    mkdirSync(path.join(writer, 'skills', 'base'), { recursive: true });
    writeFileSync(path.join(writer, 'skills', 'base', 'SKILL.md'), 'base');
    run(writer, 'add', '.'); run(writer, 'commit', '-m', 'base'); run(writer, 'push', 'origin', 'main');
    run(base, 'clone', 'remote.git', 'checkout');
    const checkout = path.join(base, 'checkout');
    writeFileSync(path.join(checkout, 'draft.md'), 'uncommitted');
    mkdirSync(path.join(checkout, '.re0')); writeFileSync(path.join(checkout, '.re0', 'catchup.log'), '원격에 없는 내용 1건, 옮기지 않는다:\n');
    mkdirSync(path.join(writer, 'skills', 'x')); writeFileSync(path.join(writer, 'skills', 'x', 'SKILL.md'), 'x');
    run(writer, 'add', '.'); run(writer, 'commit', '-m', 'new skill'); run(writer, 'push', 'origin', 'main');
    const check = () => spawnSync(process.execPath, [tool, path.join(checkout, 'skills')], { encoding: 'utf8', env, windowsHide: true });
    let result = check();
    // Each check carries the tool's own output, since a lone exit code read on Windows qa (run 47088525585) said nothing.
    assert.equal(result.status, 1, result.stdout + result.stderr); assert.match(result.stderr, /x: .*1 commits behind origin\/main/);
    assert.match(result.stderr, /원격에 없는 내용 1건/);
    run(checkout, 'merge', '--ff-only', 'origin/main');
    result = check(); assert.equal(result.status, 0, result.stdout + result.stderr); assert.match(result.stdout, /contain every skill/);
  } finally { rmSync(base, { recursive: true, force: true }); }
});

// A source and the remote it fetches, with one skill committed and pushed, for the checks below.
function sourcePair() {
  const base = mkdtempSync(path.join(os.tmpdir(), 'skill-source-'));
  const env = { ...process.env };
  for (const key of Object.keys(env)) if (key.startsWith('GIT_')) delete env[key];
  const run = (cwd, ...args) => execFileSync('git', args, { cwd, env, encoding: 'utf8', windowsHide: true, stdio: 'pipe' });
  const tool = fileURLToPath(new URL('../scripts/verify-skill-sources.mjs', import.meta.url));
  run(base, 'init', '--bare', '-b', 'main', 'remote.git');
  run(base, 'clone', 'remote.git', 'writer');
  const writer = path.join(base, 'writer');
  run(writer, 'config', 'user.name', 'Test'); run(writer, 'config', 'user.email', 'test@example.invalid'); run(writer, 'config', 'commit.gpgsign', 'false');
  mkdirSync(path.join(writer, 'skills', 'base'), { recursive: true });
  writeFileSync(path.join(writer, 'skills', 'base', 'SKILL.md'), 'base');
  run(writer, 'add', '.'); run(writer, 'commit', '-m', 'base'); run(writer, 'push', 'origin', 'main');
  run(base, 'clone', 'remote.git', 'checkout');
  const checkout = path.join(base, 'checkout');
  const check = () => spawnSync(process.execPath, [tool, path.join(checkout, 'skills')], { encoding: 'utf8', env, windowsHide: true });
  return { base, run, writer, checkout, check };
}

test('a skill the default branch changed fails until the source catches up, though its folder is there', () => {
  const { base, run, writer, checkout, check } = sourcePair();
  try {
    writeFileSync(path.join(writer, 'skills', 'base', 'SKILL.md'), 'base, fixed');
    run(writer, 'commit', '-am', 'fix the skill'); run(writer, 'push', 'origin', 'main');
    let result = check();
    assert.equal(result.status, 1, result.stdout + result.stderr); assert.match(result.stderr, /base: changed on origin\/main; .*1 commits behind origin\/main/);
    run(checkout, 'merge', '--ff-only', 'origin/main');
    result = check(); assert.equal(result.status, 0, result.stdout + result.stderr);
  } finally { rmSync(base, { recursive: true, force: true }); }
});

test('a detached HEAD fails even at the tip of the default branch', () => {
  const { base, run, checkout, check } = sourcePair();
  try {
    run(checkout, 'checkout', '--detach', 'HEAD');
    let result = check();
    assert.equal(result.status, 1, result.stdout + result.stderr); assert.match(result.stderr, /HEAD is detached at [0-9a-f]+, so nothing moves it past origin\/main/);
    run(checkout, 'checkout', 'main');
    result = check(); assert.equal(result.status, 0, result.stdout + result.stderr);
  } finally { rmSync(base, { recursive: true, force: true }); }
});
