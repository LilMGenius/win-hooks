// Where the copies live and how a copy or a restore is planned and carried out. The profile holds ignored/<repository path>/<file> beside
// ignored/manifest.json, a list of { path, class, bytes, sha256 } with paths relative to a repository and never an absolute path of any
// machine. A plan is a list of actions with a digest, so the person approves exactly what is written; every file written is read back
// and compared with the hash it was planned with before the next one.
import { existsSync, mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { digest } from '../canonical.mjs';

const sha = (bytes) => createHash('sha256').update(bytes).digest('hex');
export const storeDir = (dataRoot) => path.join(dataRoot, 'ignored');
const manifestFile = (dataRoot) => path.join(storeDir(dataRoot), 'manifest.json');
const stored = (dataRoot, p) => path.join(storeDir(dataRoot), ...p.split('/'));
const entryPath = (f) => f.repo + '/' + f.file;

export function readManifest(dataRoot) {
  if (!existsSync(manifestFile(dataRoot))) return { schemaVersion: 1, files: [] };
  const manifest = JSON.parse(readFileSync(manifestFile(dataRoot), 'utf8'));
  if (manifest.schemaVersion !== 1 || !Array.isArray(manifest.files)) throw new Error(manifestFile(dataRoot) + ' is not a manifest of ignored copies this version reads.');
  return manifest;
}

// What copying the scanned files would do: add what the profile lacks, update what differs, leave what is the same.
export function planCollect({ dataRoot, files }) {
  const have = new Map(readManifest(dataRoot).files.map((e) => [e.path, e]));
  const actions = [];
  let same = 0;
  for (const f of files) {
    const hash = sha(f.content);
    const old = have.get(entryPath(f));
    if (old?.sha256 === hash) { same++; continue; }
    actions.push({ action: old ? 'update' : 'add', path: entryPath(f), class: f.class, bytes: f.bytes, sha256: hash, content: f.content });
  }
  return { actions, same, digest: digest({ op: 'collect', actions: actions.map(({ action, path: p, sha256 }) => ({ action, p, sha256 })) }) };
}

function writeChecked(target, bytes, hash) {
  mkdirSync(path.dirname(target), { recursive: true });
  const temporary = target + '.agenv-' + process.pid;
  writeFileSync(temporary, bytes);
  if (sha(readFileSync(temporary)) !== hash) throw new Error('A copy of ' + target + ' did not read back as written, so it was not kept.');
  renameSync(temporary, target);
}

export function applyCollect({ dataRoot, plan }) {
  for (const a of plan.actions) writeChecked(stored(dataRoot, a.path), a.content, a.sha256);
  const manifest = readManifest(dataRoot);
  const byPath = new Map(manifest.files.map((e) => [e.path, e]));
  for (const a of plan.actions) byPath.set(a.path, { path: a.path, class: a.class, bytes: a.bytes, sha256: a.sha256 });
  const files = [...byPath.values()].sort((x, y) => x.path.localeCompare(y.path));
  const body = Buffer.from(JSON.stringify({ schemaVersion: 1, files }, null, 2) + '\n');
  writeChecked(manifestFile(dataRoot), body, sha(body));
  return plan.actions.map((a) => a.path);
}

// Where a repository of the profile is on this machine: the folder of that path under one of the roots.
function repoDir(roots, repo) {
  for (const root of roots) {
    const dir = repo === '_root' ? root : path.join(root, ...repo.split('/'));
    if (existsSync(dir) && statSync(dir).isDirectory()) return dir;
  }
  return null;
}

// What putting the profile's copies back would do: restore what is missing, keep a file that differs, skip what is the same.
export function planRestore({ dataRoot, roots }) {
  const actions = [];
  const kept = [];
  let same = 0;
  let elsewhere = 0;
  for (const e of readManifest(dataRoot).files) {
    // The repository part is everything before the file path inside it; the manifest keeps both in one path, so each root is tried at each split.
    const parts = e.path.split('/');
    let target = null;
    let inside = null;
    for (let cut = parts.length - 1; cut >= 0 && !target; cut--) {
      const id = cut === 0 ? '_root' : parts.slice(0, cut).join('/');
      const dir = repoDir(roots, id);
      if (dir && (cut === 0 || existsSync(path.join(dir, '.git')))) { target = dir; inside = parts.slice(cut).join('/'); }
    }
    if (!target) { elsewhere++; continue; }
    const bytes = existsSync(stored(dataRoot, e.path)) ? readFileSync(stored(dataRoot, e.path)) : null;
    if (!bytes || sha(bytes) !== e.sha256) { kept.push({ path: e.path, why: 'the profile copy is missing or damaged' }); continue; }
    const there = path.join(target, ...inside.split('/'));
    if (existsSync(there)) {
      if (sha(readFileSync(there)) === e.sha256) same++; else kept.push({ path: e.path, why: 'this machine has a different file' });
      continue;
    }
    actions.push({ action: 'restore', path: e.path, class: e.class, bytes: e.bytes, sha256: e.sha256, content: bytes, there });
  }
  return { actions, kept, same, elsewhere, digest: digest({ op: 'restore', actions: actions.map(({ path: p, sha256 }) => ({ p, sha256 })) }) };
}

export function applyRestore({ plan }) {
  for (const a of plan.actions) writeChecked(a.there, a.content, a.sha256);
  return plan.actions.map((a) => a.path);
}
