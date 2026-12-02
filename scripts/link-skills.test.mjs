import { test } from 'node:test';
import assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

test('copied files fail identity, repair shares source inode, repeat is empty, replacement is repaired', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'agenv-link-test-'));
  try {
    const repo = path.join(root, 'repo');
    const source = path.join(repo, 'skills/example');
    const target = path.join(root, 'runtime');
    await fs.mkdir(source, { recursive: true });
    await fs.mkdir(path.join(target, 'example'), { recursive: true });
    const original = path.join(source, 'SKILL.md');
    const installed = path.join(target, 'example/SKILL.md');
    await fs.writeFile(original, 'skill content');
    await fs.copyFile(original, installed);
    execFileSync('git', ['init', repo], { stdio: 'ignore', windowsHide: true });
    execFileSync('git', ['-C', repo, 'add', 'skills'], { windowsHide: true });
    const run = (...args) => execFileSync(process.execPath, [fileURLToPath(new URL('./link-skills.mjs', import.meta.url)), '--source', source, '--target', target, ...args], { encoding: 'utf8', windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    assert.match(run(), /1 repairs/);
    run('--apply');
    assert.equal((await fs.stat(original, { bigint: true })).ino, (await fs.stat(installed, { bigint: true })).ino);
    assert.match(run(), /0 repairs/);
    await fs.unlink(original);
    await fs.writeFile(original, 'skill content');
    assert.match(run(), /1 repairs/);
    run('--apply');
    await fs.unlink(installed);
    await fs.writeFile(installed, 'unreviewed changes');
    assert.throws(() => run('--apply'), /Content conflict/);
    assert.equal(await fs.readFile(installed, 'utf8'), 'unreviewed changes');
  } finally { await fs.rm(root, { recursive: true, force: true }); }
});

test('a junction leaves a same-named directory it did not create byte for byte, replaces an exact copy, and survives inode replacement and a new file without a rerun', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'agenv-junction-test-'));
  try {
    const repo = path.join(root, 'repo');
    const source = path.join(repo, 'skills/example');
    const target = path.join(root, 'runtime');
    await fs.mkdir(source, { recursive: true });
    await fs.mkdir(path.join(target, 'example'), { recursive: true });
    const original = path.join(source, 'SKILL.md');
    await fs.writeFile(original, 'skill content');
    await fs.writeFile(path.join(target, 'example/SKILL.md'), 'drifted content');
    execFileSync('git', ['init', repo], { stdio: 'ignore', windowsHide: true });
    execFileSync('git', ['-C', repo, 'add', 'skills'], { windowsHide: true });
    const run = (...args) => execFileSync(process.execPath, [fileURLToPath(new URL('./link-skills.mjs', import.meta.url)), '--source', source, '--target', target, '--link-mode', 'junction', ...args], { encoding: 'utf8', windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    assert.throws(() => run('--apply'), /did not create/);
    assert.equal(await fs.readFile(path.join(target, 'example/SKILL.md'), 'utf8'), 'drifted content');
    assert.equal((await fs.lstat(path.join(target, 'example'))).isSymbolicLink(), false);
    await fs.writeFile(path.join(target, 'example/SKILL.md'), 'skill content');
    assert.match(run(), /1 repairs; link=junction/);
    assert.match(run('--apply'), /Previous copy preserved/);
    const backups = path.join(root, 'skill-link-backups.local');
    const preserved = (await fs.readdir(backups))[0];
    assert.equal(await fs.readFile(path.join(backups, preserved, 'SKILL.md'), 'utf8'), 'skill content');
    assert.equal(await fs.realpath(path.join(target, 'example')), await fs.realpath(source));
    assert.match(run(), /0 repairs/);
    // The property hardlinks lack: a replaced inode and a file the source gained both arrive through the link.
    await fs.unlink(original);
    await fs.writeFile(original, 'rewritten by checkout');
    await fs.writeFile(path.join(source, 'references.md'), 'added later');
    execFileSync('git', ['-C', repo, 'add', 'skills'], { windowsHide: true });
    assert.match(run(), /0 repairs/);
    assert.equal(await fs.readFile(path.join(target, 'example/SKILL.md'), 'utf8'), 'rewritten by checkout');
    assert.equal(await fs.readFile(path.join(target, 'example/references.md'), 'utf8'), 'added later');
  } finally { await fs.rm(root, { recursive: true, force: true }); }
});

test('a grouped tree links every skill, an uncommitted one included, and --prune drops the link of a deleted skill', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'agenv-tree-test-'));
  try {
    const repo = path.join(root, 'repo');
    const skills = path.join(repo, 'skills');
    const target = path.join(root, 'runtime');
    const chained = path.join(root, 'chained');
    for (const s of ['depth/kept', 'depth/retired']) { await fs.mkdir(path.join(skills, s), { recursive: true }); await fs.writeFile(path.join(skills, s, 'SKILL.md'), s); }
    execFileSync('git', ['init', repo], { stdio: 'ignore', windowsHide: true });
    execFileSync('git', ['-C', repo, 'add', 'skills'], { windowsHide: true });
    await fs.mkdir(path.join(skills, 'coil/drafted'), { recursive: true });
    await fs.writeFile(path.join(skills, 'coil/drafted/SKILL.md'), 'not committed yet');
    const run = (...args) => execFileSync(process.execPath, [fileURLToPath(new URL('./link-skills.mjs', import.meta.url)), '--source', skills, '--target', target, '--target', chained, '--link-mode', 'junction', '--prune', ...args], { encoding: 'utf8', windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    assert.match(run('--apply'), /3 skills; 6 repairs/);
    assert.equal(await fs.readFile(path.join(target, 'drafted/SKILL.md'), 'utf8'), 'not committed yet');
    await fs.rm(path.join(skills, 'depth/retired'), { recursive: true });
    assert.match(run('--apply'), /Removed dangling link: .*retired/);
    await assert.rejects(fs.lstat(path.join(target, 'retired')));
    await assert.rejects(fs.lstat(path.join(chained, 'retired')));
    assert.equal(await fs.readFile(path.join(target, 'kept/SKILL.md'), 'utf8'), 'depth/kept');
    assert.match(run(), /0 repairs/);
  } finally { await fs.rm(root, { recursive: true, force: true }); }
});

test('a link into another checkout is a conflict, never displaced', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'agenv-owner-test-'));
  try {
    const repo = path.join(root, 'repo');
    const other = path.join(root, 'other/same');
    const target = path.join(root, 'runtime');
    await fs.mkdir(path.join(repo, 'skills/same'), { recursive: true });
    await fs.writeFile(path.join(repo, 'skills/same/SKILL.md'), 'mine');
    await fs.mkdir(other, { recursive: true });
    await fs.mkdir(target, { recursive: true });
    await fs.symlink(other, path.join(target, 'same'), 'junction');
    execFileSync('git', ['init', repo], { stdio: 'ignore', windowsHide: true });
    const run = (...args) => execFileSync(process.execPath, [fileURLToPath(new URL('./link-skills.mjs', import.meta.url)), '--source', path.join(repo, 'skills'), '--target', target, '--link-mode', 'junction', ...args], { encoding: 'utf8', windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    assert.throws(() => run('--apply'), /points elsewhere/);
    assert.equal(await fs.realpath(path.join(target, 'same')), await fs.realpath(other));
  } finally { await fs.rm(root, { recursive: true, force: true }); }
});

const git = (repo, ...args) => execFileSync('git', ['-C', repo, '-c', 'user.name=fixture', '-c', 'user.email=fixture@example.invalid', '-c', 'commit.gpgsign=false', ...args], { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
const linkSkills = (source, target, ...args) => execFileSync(process.execPath, [fileURLToPath(new URL('./link-skills.mjs', import.meta.url)), '--source', source, '--target', target, ...args], { encoding: 'utf8', windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });

test('a hard link left stale by a source rewrite is repaired, never mistaken for an edit', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'agenv-stale-link-'));
  try {
    const repo = path.join(root, 'repo');
    const source = path.join(repo, 'skills/example');
    const target = path.join(root, 'runtime');
    await fs.mkdir(source, { recursive: true });
    const original = path.join(source, 'SKILL.md');
    await fs.writeFile(original, 'version one');
    execFileSync('git', ['init', repo], { stdio: 'ignore', windowsHide: true });
    git(repo, 'add', 'skills');
    git(repo, 'commit', '-qm', 'one');
    linkSkills(source, target, '--apply');
    // An editor or checkout that writes a new file breaks the link: the install keeps version one.
    await fs.unlink(original);
    await fs.writeFile(original, 'version two');
    git(repo, 'commit', '-qam', 'two');
    const installed = path.join(target, 'example/SKILL.md');
    assert.equal(await fs.readFile(installed, 'utf8'), 'version one');
    assert.match(linkSkills(source, target), /1 repairs/);
    linkSkills(source, target, '--apply');
    assert.equal(await fs.readFile(installed, 'utf8'), 'version two');
    assert.equal((await fs.stat(original, { bigint: true })).ino, (await fs.stat(installed, { bigint: true })).ino);
    assert.equal(await fs.readFile(original, 'utf8'), 'version two');
  } finally { await fs.rm(root, { recursive: true, force: true }); }
});

test('a link that cannot be made fails the run and never prints a pass', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'agenv-link-fail-'));
  try {
    const repo = path.join(root, 'repo');
    const source = path.join(repo, 'skills/example');
    const target = path.join(root, 'runtime');
    await fs.mkdir(source, { recursive: true });
    await fs.writeFile(path.join(source, 'SKILL.md'), 'content');
    execFileSync('git', ['init', repo], { stdio: 'ignore', windowsHide: true });
    git(repo, 'add', 'skills');
    // A file where the target root must be a directory makes every link impossible.
    await fs.writeFile(target, 'not a directory');
    let out = '';
    assert.throws(() => { out = linkSkills(source, target, '--apply'); });
    assert.doesNotMatch(out, /PASS/);
    assert.equal(await fs.readFile(target, 'utf8'), 'not a directory');
  } finally { await fs.rm(root, { recursive: true, force: true }); }
});


test('a link is prepared beside its name before the entry it replaces moves, so a failure leaves the entry in place', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'agenv-link-swap-'));
  try {
    const repo = path.join(root, 'repo');
    const source = path.join(repo, 'skills/example');
    const target = path.join(root, 'runtime');
    await fs.mkdir(source, { recursive: true });
    await fs.writeFile(path.join(source, 'SKILL.md'), 'content');
    await fs.mkdir(path.join(target, 'example'), { recursive: true });
    await fs.writeFile(path.join(target, 'example/SKILL.md'), 'content');
    execFileSync('git', ['init', repo], { stdio: 'ignore', windowsHide: true });
    git(repo, 'add', 'skills');
    // A file where the staging folder goes makes the new link impossible to prepare.
    await fs.writeFile(path.join(root, 'skill-link-staging.local'), 'not a directory');
    assert.throws(() => linkSkills(source, target, '--link-mode', 'junction', '--apply'));
    assert.equal((await fs.lstat(path.join(target, 'example'))).isSymbolicLink(), false, 'the copy an open session listed must stay at its name');
    assert.equal(await fs.readFile(path.join(target, 'example/SKILL.md'), 'utf8'), 'content');
    await fs.rm(path.join(root, 'skill-link-staging.local'));
    assert.match(linkSkills(source, target, '--link-mode', 'junction', '--apply'), /PASS/);
    assert.equal(await fs.realpath(path.join(target, 'example')), await fs.realpath(source));
    assert.deepEqual(await fs.readdir(root).then((names) => names.filter((n) => n.startsWith('skill-link-staging'))), [], 'no staging folder is left behind');
  } finally { await fs.rm(root, { recursive: true, force: true }); }
});

test('a name a skill lists under Former name keeps its scripts path through a folder that links only scripts', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'agenv-former-test-'));
  try {
    const repo = path.join(root, 'repo');
    const skills = path.join(repo, 'skills');
    const target = path.join(root, 'runtime');
    for (const s of ['machine/turns', 'machine/kit']) { await fs.mkdir(path.join(skills, s, 'scripts'), { recursive: true }); await fs.writeFile(path.join(skills, s, 'SKILL.md'), s); }
    await fs.writeFile(path.join(skills, 'machine/turns/scripts/turns.mjs'), 'lock');
    execFileSync('git', ['init', repo], { stdio: 'ignore', windowsHide: true });
    execFileSync('git', ['-C', repo, 'add', 'skills'], { windowsHide: true });
    const run = (...args) => execFileSync(process.execPath, [fileURLToPath(new URL('./link-skills.mjs', import.meta.url)), '--source', skills, '--target', target, '--link-mode', 'junction', '--prune', ...args], { encoding: 'utf8', windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    run('--apply');
    // A folder someone keeps under another name the merge retires is theirs.
    await fs.mkdir(path.join(target, 'tidy'));
    await fs.writeFile(path.join(target, 'tidy/notes.txt'), 'mine');
    // The merge: turns's script moves into kit, whose SKILL.md lists both retired names.
    await fs.rename(path.join(skills, 'machine/turns/scripts/turns.mjs'), path.join(skills, 'machine/kit/scripts/turns.mjs'));
    await fs.rm(path.join(skills, 'machine/turns'), { recursive: true });
    await fs.writeFile(path.join(skills, 'machine/kit/SKILL.md'), 'kit\n\n## Former name\n\n| Deprecated | Renamed to |\n| --- | --- |\n| `turns` | `kit` (turns module) |\n| `tidy` | `kit` (trim module) |\n| `tidy-old` | `kit` (trim module) |\n');
    const merged = run('--apply');
    assert.match(merged, /Removed dangling link: .*turns/);
    assert.match(merged, /Redirected former name: .*turns/);
    assert.equal(await fs.readFile(path.join(target, 'turns/scripts/turns.mjs'), 'utf8'), 'lock');
    assert.equal((await fs.lstat(path.join(target, 'turns'))).isSymbolicLink(), false);
    assert.deepEqual(await fs.readdir(path.join(target, 'turns')), ['scripts']);
    assert.deepEqual(await fs.readdir(path.join(target, 'tidy')), ['notes.txt']);
    // A former name no link held stays free.
    await assert.rejects(fs.lstat(path.join(target, 'tidy-old')));
    assert.match(run(), /0 repairs/);
    // The new skill moves to another area: the redirect follows it on the next run.
    await fs.mkdir(path.join(skills, 'ops'), { recursive: true });
    await fs.rename(path.join(skills, 'machine/kit'), path.join(skills, 'ops/kit'));
    run('--apply');
    assert.equal(await fs.readFile(path.join(target, 'turns/scripts/turns.mjs'), 'utf8'), 'lock');
    assert.match(run(), /0 repairs/);
  } finally { await fs.rm(root, { recursive: true, force: true }); }
});

test('a former name whose row names a module folder keeps that folder as its scripts path', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'agenv-former-folder-test-'));
  try {
    const repo = path.join(root, 'repo');
    const skills = path.join(repo, 'skills');
    const target = path.join(root, 'runtime');
    for (const s of ['agent/old-sessions', 'agent/tidy']) { await fs.mkdir(path.join(skills, s, 'scripts'), { recursive: true }); await fs.writeFile(path.join(skills, s, 'SKILL.md'), s); }
    await fs.writeFile(path.join(skills, 'agent/old-sessions/scripts/scrub.mjs'), 'sessions');
    await fs.writeFile(path.join(skills, 'agent/tidy/scripts/scrub.mjs'), 'not this one');
    execFileSync('git', ['init', repo], { stdio: 'ignore', windowsHide: true });
    execFileSync('git', ['-C', repo, 'add', 'skills'], { windowsHide: true });
    const run = (...args) => execFileSync(process.execPath, [fileURLToPath(new URL('./link-skills.mjs', import.meta.url)), '--source', skills, '--target', target, '--link-mode', 'junction', '--prune', ...args], { encoding: 'utf8', windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    run('--apply');
    // Two retired skills each shipped scripts/scrub.mjs, so the merge keeps each in a module folder its row names.
    await fs.mkdir(path.join(skills, 'agent/tidy/scripts/sessions'));
    await fs.rename(path.join(skills, 'agent/old-sessions/scripts/scrub.mjs'), path.join(skills, 'agent/tidy/scripts/sessions/scrub.mjs'));
    await fs.rm(path.join(skills, 'agent/old-sessions'), { recursive: true });
    await fs.writeFile(path.join(skills, 'agent/tidy/SKILL.md'), 'tidy\n\n## Former name\n\n| Deprecated | Renamed to |\n| --- | --- |\n| `old-sessions` | `tidy` (sessions module, `scripts/sessions/`) |\n');
    assert.match(run('--apply'), /Redirected former name: .*old-sessions/);
    assert.equal(await fs.readFile(path.join(target, 'old-sessions/scripts/scrub.mjs'), 'utf8'), 'sessions');
    assert.match(run(), /0 repairs/);
  } finally { await fs.rm(root, { recursive: true, force: true }); }
});

