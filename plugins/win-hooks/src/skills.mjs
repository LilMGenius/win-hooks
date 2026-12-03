// Skill folders a live session listed at its start (CASE-37).
//
// A host reads the list of skill folders once, when a session starts, and
// opens a SKILL.md by that path when the skill is called. An installer that
// replaces a skill folder by deleting it and writing it again leaves a window
// where the path is gone, and one that stops halfway, or removes a skill from
// one skills root while the same skill stays installed in another, leaves the
// path gone for good: the session reports `failed to read file (os error 2)`.
//
// Every heal records the skill folders its host lists. A recorded folder that
// lost its SKILL.md is linked, with a junction, to the same skill still
// installed in another skills root, so the open session reads it again. A
// skill installed in no root any more was removed on purpose and stays
// removed. Nothing real is touched: a folder holding any file is someone's
// work or an install in progress, and removing a junction does not follow it.

import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync, renameSync, rmdirSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { basename, join, resolve } from 'node:path';
import { toPosix } from './env.mjs';
import { RECORD_TTL_MS } from './stale.mjs';

const RECORDS = 'skills.json';

const lstatOf = (path) => {
  try {
    return lstatSync(path);
  } catch {
    return null;
  }
};

const childNames = (dir) => {
  try {
    return readdirSync(dir);
  } catch {
    return [];
  }
};

const hasSkill = (dir) => existsSync(join(dir, 'SKILL.md'));

const recordsFile = (host) => join(host.stateDir, RECORDS);

function readRecords(host, now) {
  let data;
  try {
    data = JSON.parse(readFileSync(recordsFile(host), 'utf8'));
  } catch {
    return {};
  }
  return Object.fromEntries(Object.entries(data || {}).filter(([, at]) => {
    const age = now - Date.parse(at);
    return age >= 0 && age < RECORD_TTL_MS;
  }));
}

// Note every skill folder this host lists right now. Written through a
// rename, so a concurrent heal never reads half a file.
export function recordSkills(host, now = Date.now()) {
  const dirs = (host.skillRoots || []).flatMap((root) => childNames(root).map((name) => join(root, name))).filter(hasSkill);
  if (!dirs.length) return;
  try {
    const records = readRecords(host, now);
    for (const dir of dirs) records[toPosix(resolve(dir))] = new Date(now).toISOString();
    mkdirSync(host.stateDir, { recursive: true });
    const tmp = recordsFile(host) + '.' + process.pid;
    writeFileSync(tmp, JSON.stringify(records, null, 2) + '\n');
    renameSync(tmp, recordsFile(host));
  } catch { /* a missing record costs a restart, never a session */ }
}

// The same skill installed in another root, resolved to its real folder, so
// a link never points through the path it repairs.
function otherInstall(dir, sources) {
  const name = basename(dir);
  for (const root of sources) {
    const candidate = join(root, name);
    if (toPosix(resolve(candidate)).toLowerCase() === toPosix(resolve(dir)).toLowerCase() || !hasSkill(candidate)) continue;
    try {
      return realpathSync(candidate);
    } catch { /* gone between the check and the read */ }
  }
  return null;
}

// Every recorded skill folder that lost its SKILL.md and can be linked to
// another install: `missing` (removed whole), `emptied` (an empty folder left
// behind) or `dangling` (a link whose target is gone). Reads only.
export function staleSkills(host, sources, now = Date.now()) {
  const found = [];
  for (const recorded of Object.keys(readRecords(host, now))) {
    const dir = resolve(recorded);
    if (hasSkill(dir)) continue;
    const st = lstatOf(dir);
    let state;
    if (!st) state = 'missing';
    else if (st.isSymbolicLink()) state = 'dangling';
    else if (st.isDirectory() && !childNames(dir).length) state = 'emptied';
    else continue;
    const source = otherInstall(dir, sources);
    if (source) found.push({ name: basename(dir), dir, source, state });
  }
  return found;
}

// Link every folder staleSkills finds to its other install; one line each.
export function restoreSkills(host, sources, now = Date.now()) {
  const lines = [];
  for (const s of staleSkills(host, sources, now)) {
    try {
      if (s.state === 'dangling') {
        try { unlinkSync(s.dir); } catch { rmdirSync(s.dir); }
      } else if (s.state === 'emptied') rmdirSync(s.dir);
      symlinkSync(s.source, s.dir, 'junction');
    } catch (e) {
      lines.push('could not restore skill ' + s.name + ' - ' + e.message);
      continue;
    }
    lines.push('restored skill ' + s.name + ' (' + s.state + ') for the sessions that listed it, linked to '
      + toPosix(s.source));
  }
  return lines;
}
