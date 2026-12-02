#!/usr/bin/env node
// Node's link/stat primitives own identity and linking; no content-based claim of identity.
// https://nodejs.org/api/fs.html#fspromiseslinkexistingpath-newpath
import { promises as fs } from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { execFileSync } from 'node:child_process';
import { parseArgs } from 'node:util';

const { values } = parseArgs({ options: {
  source: { type: 'string', multiple: true }, target: { type: 'string', multiple: true },
  apply: { type: 'boolean', default: false }, 'link-mode': { type: 'string', default: 'hardlink' },
  prune: { type: 'boolean', default: false },
} });
if (!values.source?.length) throw new Error('Use --source <repository skill directory>... [--target <agent skills root>] [--link-mode junction|hardlink] [--prune] [--apply]');
if (!['junction', 'hardlink'].includes(values['link-mode'])) throw new Error('--link-mode accepts junction or hardlink');
const junctionMode = values['link-mode'] === 'junction';
if (values.prune && !junctionMode) throw new Error('--prune removes dangling directory links and needs --link-mode junction');
const targets = (values.target ?? [path.join(os.homedir(), '.agents/skills'), path.join(os.homedir(), '.claude/skills')]).map(p => path.resolve(p));
const operations = [];
const conflicts = [];
// A new link is made beside its name and renamed into place, so a session that listed the skill
// meets the old entry or the new one, never a missing name for longer than two renames, and a
// link that cannot be made leaves the old entry where it was.
async function linkBeside(op) {
  const staging = path.join(path.dirname(path.dirname(op.directory)), 'skill-link-staging.local');
  await fs.mkdir(staging, { recursive: true });
  const beside = path.join(staging, path.basename(op.directory) + '-' + process.pid);
  await fs.symlink(op.skill, beside, 'junction');
  if (await fs.realpath(beside) !== op.skill) { await fs.rmdir(beside); throw new Error(`Identity check failed: ${beside}`); }
  return { beside, staging };
}
async function moveIntoPlace({ beside, staging }, directory, skill) {
  await fs.rename(beside, directory);
  await fs.rmdir(staging).catch(() => {});
  if (await fs.realpath(directory) !== skill) throw new Error(`Identity check failed: ${directory}`);
}
async function lstat(p) { try { return await fs.lstat(p, { bigint: true }); } catch (e) { if (e.code === 'ENOENT') return null; throw e; } }
async function exists(p) { try { await fs.stat(p); return true; } catch (e) { if (e.code === 'ENOENT') return false; throw e; } }
// The device of the nearest existing ancestor, which is where a new link would be created.
async function deviceOf(p) { for (let at = p; ; at = path.dirname(at)) { const s = await lstat(at); if (s) return s.dev; if (path.dirname(at) === at) return null; } }
// Bytes git once committed at this path: an installed file holding them is an earlier link to
// this source left behind by a replacement, not someone's edit.
function committedBefore(repo, file, installed) {
  try {
    const blob = execFileSync('git', ['-C', repo, 'hash-object', '--', installed], { encoding: 'utf8', windowsHide: true }).trim();
    const history = execFileSync('git', ['-C', repo, 'log', '--all', '--format=', '--raw', '--no-abbrev', '--', path.relative(repo, file).split(path.sep).join('/')], { encoding: 'utf8', windowsHide: true });
    return history.split('\n').some((line) => line.split(' ').includes(blob));
  } catch { return false; }
}
async function files(p, repo, tracked) {
  const result = [];
  for (const item of await fs.readdir(p, { withFileTypes: true })) {
    const file = path.join(p, item.name);
    if (item.isSymbolicLink()) throw new Error(`Source contains a symlink: ${file}`);
    if (item.isDirectory()) result.push(...await files(file, repo, tracked));
    else if (item.isFile() && tracked.has(path.relative(repo, file).split(path.sep).join('/'))) result.push(file);
  }
  return result;
}
// A source is a skill, a folder of skills, or a tree of grouped folders (paperthin keeps
// skills/<group>/<skill>); every folder holding a SKILL.md is a skill and is not descended into.
async function findSkills(dir) {
  if (await lstat(path.join(dir, 'SKILL.md'))) return [dir];
  const found = [];
  for (const item of await fs.readdir(dir, { withFileTypes: true })) {
    if (item.isDirectory() && !item.name.startsWith('.') && item.name !== 'node_modules') found.push(...await findSkills(path.join(dir, item.name)));
  }
  return found;
}
// The names a skill took over, from the first column of its "## Former name" table, each with the scripts folder its row names
// in backticks (`scripts/<module>/`, when several retired skills each kept a scripts/scrub.mjs) or else the skill's own.
function formerNames(skillText) {
  const section = skillText.split(/^## /m).find((part) => /^Former names?\b/.test(part));
  if (!section) return [];
  return section.split('\n').map((line) => line.match(/^\|\s*`([a-z0-9][a-z0-9-]*)`\s*\|(.*)$/)).filter(Boolean)
    .map(([, name, rest]) => ({ name, folder: rest.match(/`(scripts\/[\w./-]*\/)`/)?.[1] ?? 'scripts' }));
}
// Removes a directory link entry alone; whatever it pointed at stays.
async function removeLinkEntry(link) {
  await fs.rm(link, { recursive: false, force: false }).catch(async e => { if (e.code === 'EISDIR' || e.code === 'EPERM' || e.code === 'ERR_FS_EISDIR') await fs.rmdir(link); else throw e; });
}
const sources = await Promise.all(values.source.map(s => fs.realpath(path.resolve(s))));
const skills = [];
for (const source of sources) {
  const git = args => execFileSync('git', args, { cwd: source, encoding: 'utf8', windowsHide: true }).trim();
  const repo = await fs.realpath(git(['rev-parse', '--show-toplevel']));
  const tracked = new Set(git(['ls-files', '-z', '--full-name']).split('\0'));
  const found = await findSkills(source);
  if (!found.length) throw new Error(`No skill found: ${source}`);
  for (const skill of found) skills.push({ skill, source, repo, tracked });
}
const names = new Map();
for (const { skill } of skills) {
  const name = path.basename(skill);
  if (names.has(name)) throw new Error(`Two sources ship the skill ${name}: ${names.get(name)} and ${skill}`);
  names.set(name, skill);
}
for (const { skill, source, repo, tracked } of skills) {
  const members = await files(skill, repo, tracked);
  // A directory link serves the folder whatever its git state, so a skill being written is
  // live in every host before its first commit; a hardlinked copy only carries tracked files.
  if (!junctionMode && !members.includes(path.join(skill, 'SKILL.md'))) throw new Error(`SKILL.md must be tracked: ${skill}`);
  for (const target of targets) {
    const directory = path.join(target, path.basename(skill));
    if (directory === skill || source.startsWith(directory + path.sep)) throw new Error('Destination overlaps source');
    const dirInfo = await lstat(directory);
    // A hard link cannot cross filesystems; say so before anything is written, instead of
    // failing halfway or falling back to a copy that would not follow the source.
    if (!junctionMode && (await deviceOf(directory)) !== (await fs.stat(skill, { bigint: true })).dev) {
      conflicts.push(`Hard links cannot cross filesystems: ${skill} -> ${directory}; use --link-mode junction`);
      continue;
    }
    // One link at the directory carries every later change to the source: a checkout that
    // replaces file inodes, a file the source adds, and a file it deletes all arrive without
    // a rerun, which per-file hardlinks cannot do. The cost is that the source checkout must
    // stay where it is, so this mode is chosen rather than assumed.
    if (junctionMode) {
      if (dirInfo?.isSymbolicLink()) {
        if (await exists(directory)) {
          if (await fs.realpath(directory) === skill) continue;
          // A link into another checkout is that checkout's install, never displaced from here.
          conflicts.push(`Directory points elsewhere: ${directory} -> ${await fs.realpath(directory)}`);
          continue;
        }
        operations.push({ kind: 'relink', directory, skill });
        continue;
      }
      // A real directory of the same name is replaced only when it is an exact copy of this
      // skill; anything else is a person's directory and is left byte for byte as it is.
      if (dirInfo) {
        const installedFiles = [];
        const walk = async (d) => { for (const item of await fs.readdir(d, { withFileTypes: true })) { const f = path.join(d, item.name); if (item.isDirectory()) await walk(f); else installedFiles.push(path.relative(directory, f)); } };
        await walk(directory);
        const expected = new Set(members.map((f) => path.relative(skill, f)));
        let same = installedFiles.length === expected.size;
        for (const rel of installedFiles) if (same && (!expected.has(rel) || !(await fs.readFile(path.join(skill, rel))).equals(await fs.readFile(path.join(directory, rel))))) same = false;
        if (!same) { conflicts.push(`A directory this source did not create holds the name: ${directory}; move or rename it to link the skill`); continue; }
      }
      operations.push({ kind: 'junction', directory, skill, existing: Boolean(dirInfo) });
      continue;
    }
    if (dirInfo?.isSymbolicLink()) {
      const resolved = await fs.realpath(directory);
      if (resolved === skill || targets.some(root => path.join(root, path.basename(skill)) === resolved)) {
        // Preserve the previous directory link as a recoverable sibling before materializing file links.
        operations.push({ kind: 'directory', directory });
      } else { conflicts.push(`Directory points elsewhere: ${directory}`); continue; }
    }
    for (const file of members) {
      const destination = path.join(directory, path.relative(skill, file));
      let parent = path.dirname(destination);
      while (parent !== directory) {
        if ((await lstat(parent))?.isSymbolicLink()) throw new Error(`Nested destination link requires review: ${parent}`);
        parent = path.dirname(parent);
      }
      const a = await fs.stat(file, { bigint: true });
      const b = await lstat(destination);
      if (b && !b.isSymbolicLink() && a.dev === b.dev && a.ino === b.ino && !dirInfo?.isSymbolicLink()) continue;
      const stale = b && !(await fs.readFile(file)).equals(await fs.readFile(destination));
      if (stale && !committedBefore(repo, file, destination)) { conflicts.push(`Content conflict: ${destination}`); continue; }
      operations.push({ kind: 'file', file, destination, stale: Boolean(stale) });
    }
  }
}
// A skill a source deleted or renamed leaves its link dangling in every target; --prune removes
// such a link when it named a source or another target root, and nothing that resolves.
if (values.prune) {
  const within = (p, roots) => roots.some(root => p === root || p.toLowerCase().startsWith(root.toLowerCase() + path.sep));
  for (const target of targets) {
    let entries = [];
    try { entries = await fs.readdir(target, { withFileTypes: true }); } catch (e) { if (e.code !== 'ENOENT') throw e; }
    for (const item of entries) {
      const directory = path.join(target, item.name);
      if (names.has(item.name) || !(await lstat(directory))?.isSymbolicLink() || await exists(directory)) continue;
      const pointed = path.resolve(target, (await fs.readlink(directory)).replace(/^\\\\\?\\/, ''));
      if (within(pointed, [...sources, ...targets])) operations.push({ kind: 'prune', directory, pointed });
    }
  }
}
// A caller written before a skill was merged or renamed (a scheduled task, a running unit's
// prompt, a rule) still runs <target>/<former name>/scripts/<file>. When --prune drops the link a
// merge left dangling, a plain folder of that name takes its place, holding one junction, scripts,
// to the new skill's scripts; with no SKILL.md in it no host lists a second skill, and --prune
// leaves it, since it is no link. A name nothing holds stays free, and a folder of that name
// holding anything else is someone's and stays as it is.
if (junctionMode) {
  for (const { skill } of skills) {
    for (const { name: former, folder } of formerNames(await fs.readFile(path.join(skill, 'SKILL.md'), 'utf8'))) {
      const scripts = path.resolve(skill, folder);
      if (names.has(former) || !(await exists(scripts))) continue;
      for (const target of targets) {
        const directory = path.join(target, former);
        const info = await lstat(directory);
        if (!info) continue;
        if (operations.some((op) => op.kind === 'prune' && op.directory === directory)) { operations.push({ kind: 'redirect', directory, scripts }); continue; }
        if (info.isSymbolicLink()) continue;
        const link = path.join(directory, 'scripts');
        const entries = await fs.readdir(directory);
        if (entries.length !== 1 || entries[0] !== 'scripts' || !(await lstat(link))?.isSymbolicLink()) continue;
        if (await exists(link) && await fs.realpath(link) === scripts) continue;
        operations.push({ kind: 'redirect', directory, scripts, existing: true });
      }
    }
  }
}
if (conflicts.length) throw new Error(conflicts.join('\n'));
console.log(`${skills.length} skills; ${operations.length} repairs; link=${values['link-mode']}; mode=${values.apply ? 'apply' : 'audit'}`);
if (values.apply) {
  for (const op of operations) {
    if (op.kind === 'prune' || op.kind === 'relink') {
      const prepared = op.kind === 'relink' ? await linkBeside(op) : null;
      // Removes the link entry alone; its target is already gone.
      await removeLinkEntry(op.directory);
      console.log(op.kind === 'prune' ? `Removed dangling link: ${op.directory} -> ${op.pointed}` : `Relinked dangling link: ${op.directory}`);
      if (op.kind === 'prune') continue;
      await moveIntoPlace(prepared, op.directory, op.skill);
      continue;
    }
    if (op.kind === 'redirect') {
      const link = path.join(op.directory, 'scripts');
      await fs.mkdir(op.directory, { recursive: true });
      if (op.existing) await removeLinkEntry(link);
      await fs.symlink(op.scripts, link, 'junction');
      if (await fs.realpath(link) !== op.scripts) throw new Error(`Identity check failed: ${link}`);
      console.log(`Redirected former name: ${link} -> ${op.scripts}`);
      continue;
    }
    if (op.kind === 'junction') {
      await fs.mkdir(path.dirname(op.directory), { recursive: true });
      const prepared = await linkBeside(op);
      if (op.existing) {
        // The installed directory is preserved whole rather than compared away: a junction
        // displaces content it did not write, and differing bytes stay readable for review.
        const backupRoot = path.join(path.dirname(path.dirname(op.directory)), 'skill-link-backups.local');
        await fs.mkdir(backupRoot, { recursive: true });
        const backup = path.join(backupRoot, path.basename(op.directory) + '-' + Date.now());
        await fs.rename(op.directory, backup);
        console.log(`Previous copy preserved: ${backup}`);
      }
      await moveIntoPlace(prepared, op.directory, op.skill);
      continue;
    }
    if (op.kind === 'directory') {
      const backupRoot = path.join(path.dirname(path.dirname(op.directory)), 'skill-link-backups.local');
      await fs.mkdir(backupRoot, { recursive: true });
      const backup = path.join(backupRoot, path.basename(op.directory) + '-' + Date.now());
      await fs.rename(op.directory, backup);
      console.log(`Previous directory link preserved: ${backup}`);
      await fs.mkdir(op.directory, { recursive: true });
      continue;
    }
    await fs.mkdir(path.dirname(op.destination), { recursive: true });
    // Create first: unsupported filesystems or cross-device links fail without touching the destination.
    const temporary = op.destination + '.link.local-' + process.pid;
    await fs.link(op.file, temporary);
    try {
      const previous = await lstat(op.destination);
      if (previous && !op.stale && !(await fs.readFile(op.file)).equals(await fs.readFile(op.destination))) throw new Error(`Destination changed during reconciliation: ${op.destination}`);
      if (previous) await fs.unlink(op.destination); // Preflight proved identical bytes or an earlier committed version; source stays intact.
      await fs.rename(temporary, op.destination);
    } catch (e) { await fs.unlink(temporary).catch(() => {}); throw e; }
    const a = await fs.stat(op.file, { bigint: true });
    const b = await fs.stat(op.destination, { bigint: true });
    if (a.dev !== b.dev || a.ino !== b.ino) throw new Error(`Identity check failed: ${op.destination}`);
  }
  console.log(junctionMode
    ? 'PASS: every target resolves to the source directory; no rerun is needed after checkout or file replacement'
    : 'PASS: all repaired files share source device and inode; rerun after checkout or atomic file replacement');
} else for (const op of operations) console.log(op.destination ?? op.directory);
