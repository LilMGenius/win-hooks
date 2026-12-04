// Saving a person's environment into their data root, in two steps so nothing lands unseen.
// prepareSave reads every selected file into a staging directory under the state root: each
// file is read twice with its size and modification time compared around the reads, a file that
// keeps changing is retried twice and then reported as a conflict, and any conflict, refused
// secret or failed read means the save cannot be committed at all, so a torn snapshot is never
// produced. Credentials under secrets/ stay out unless explicitly included and become
// authentication requirements instead; a nonsecret file that carries a token or a planted canary
// is refused rather than quietly scrubbed. Session records join only under an enabled local
// policy and inside the profile's window. The result is a preview with a digest; commitSave
// writes the data root only when given that digest as approval, and nothing here pushes
// anywhere, so no profile content leaves the machine (arcadia thingsflow#3).
import { createHash } from 'node:crypto';
import { existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { digest, sha256 } from './canonical.mjs';
import { collectRecords } from './collect.mjs';
import { TEXT_EXTENSIONS, toPortable } from './portable.mjs';
import { pickPaths, stripPaths } from './profiles/files.mjs';
import { redactString } from './redact.mjs';
import { writeAtomic } from './rollback.mjs';
import { expandTokens } from './runtime.mjs';

export class SaveError extends Error {
  constructor(code, message) { super(message); this.code = code; }
}

// Live files are read through io (node:fs by default), so a test can play a writer that changes
// a file between any two reads without depending on how a scheduler shares the CPU.
const nodeIo = { statSync, readFileSync };

function fingerprint(file, io) {
  try { const s = io.statSync(file); return s.size + ':' + s.mtimeMs + ':' + sha256(io.readFileSync(file)); } catch { return 'gone'; }
}

function readStable(file, retries, io) {
  for (let attempt = 0; attempt <= retries; attempt++) {
    const s1 = io.statSync(file);
    const first = io.readFileSync(file);
    const second = io.readFileSync(file);
    const s2 = io.statSync(file);
    if (s1.size === s2.size && s1.mtimeMs === s2.mtimeMs && first.equals(second) && first.length === s2.size) return { bytes: first, attempts: attempt + 1, seen: s2.size + ':' + s2.mtimeMs + ':' + sha256(first) };
  }
  return null;
}

const matchesInclude = (name, include) => !include || [].concat(include).some((p) => (p.startsWith('*') ? name.endsWith(p.slice(1)) : name === p));

function listTree(root, include, rel = '') {
  const out = [];
  for (const e of readdirSync(path.join(root, rel), { withFileTypes: true })) {
    const r = path.join(rel, e.name);
    if (e.isDirectory()) out.push(...listTree(root, include, r));
    else if (e.isFile() && matchesInclude(e.name, include)) out.push(r);
  }
  return out.sort();
}

// The person's file in the data root, followed through a link so the link itself survives.
function targetIn(dataRoot, repo) {
  const p = path.join(dataRoot, repo);
  // A file that is not there yet is written at its path; any other failure to read the entry or
  // follow its link is real.
  let st;
  try { st = lstatSync(p); } catch (e) { if (e.code === 'ENOENT' || e.code === 'ENOTDIR') return p; throw e; }
  return st.isSymbolicLink() ? realpathSync(p) : p;
}

export async function prepareSave(options) {
  return withRecords(capture(options));
}

// Files that hold identity or credentials by what they are, whatever a profile calls them: a person's
// identity and login records, the GnuPG key store, private keys, and the credential files agents
// keep. They are never saved, with secrets included or not; the person signs in again or carries
// them by their own means.
const NEVER = [
  [/(^|[\\/])\.gnupg([\\/]|$)/i, 'the GnuPG key store'],
  [/(^|[\\/])(identity|logins)\.json$/i, 'identity and login records'],
  [/(^|[\\/])(id_(rsa|dsa|ecdsa|ed25519)|[^\\/]+\.(pem|key|p12|pfx|gpg|asc))$/i, 'a private key'],
  [/(^|[\\/])(secring|pubring|trustdb)\.[a-z]+$|(^|[\\/])private-keys-v1\.d([\\/]|$)/i, 'the GnuPG key store'],
];
// A credential file an agent keeps is saved only under secrets/, which the person includes and
// confirms; anywhere else it is refused. An entry under secrets/ that its profile marks keyMaterial
// is the one way past the list above: the person named that key or record in their own manifest,
// it still stays out without --include-secrets, and the save command refuses it unless the data
// root's remote is private (src/commands/save.mjs).
const CREDENTIAL = /(^|[\\/])(\.?credentials(\.json)?|auth\.json|\.git-credentials|\.netrc|_netrc)$/i;
export const neverSaved = (live, repo = '', keyMaterial = false) => (keyMaterial && repo.startsWith('secrets/') ? null : NEVER.find(([re]) => re.test(live) || re.test(repo))?.[1]) ?? (!repo.startsWith('secrets/') && CREDENTIAL.test(live) ? 'a credential file outside secrets/' : null);

function capture({ dataRoot, profile, home, includeSecrets = false, lists = {}, platform = process.platform, cliProxyApiHome, retries = 2, policy, records, io = nodeIo }) {
  const entries = [];
  const conflicts = [];
  const refused = [];
  const failures = [];
  const authRequirements = [];
  const skipped = [];
  const expand = (live) => expandTokens(live, { home, cliProxyApiHome, windows: platform === 'win32' });
  const take = (repo, live, rewrite, omit = [], only = [], keyMaterial = false) => {
    const never = neverSaved(live, repo, keyMaterial);
    if (never) { refused.push({ repo, reason: never + ' is never saved' }); return; }
    const got = readStable(live, retries, io);
    if (!got) { conflicts.push({ repo, reason: 'kept changing while it was read' }); return; }
    let bytes = got.bytes;
    if (rewrite) bytes = Buffer.from(toPortable(bytes.toString('utf8'), home));
    if (omit.length) {
      try { bytes = Buffer.from(stripPaths(bytes.toString('utf8'), omit)); }
      catch { refused.push({ repo, reason: 'is not JSON, so the fields it omits cannot be left out' }); return; }
    }
    if (only.length) {
      try { bytes = Buffer.from(pickPaths(bytes.toString('utf8'), only)); }
      catch { refused.push({ repo, reason: 'is not JSON, so only its named fields cannot be taken' }); return; }
    }
    if (!repo.startsWith('secrets/')) {
      const text = bytes.toString('latin1');
      if (redactString(text) !== text) { refused.push({ repo, reason: 'carries a credential or planted canary' }); return; }
    }
    entries.push({ repo, bytes, attempts: got.attempts, live, rewrite, omit, only, keyMaterial, seen: got.seen });
  };
  for (const f of profile.files ?? []) {
    if (f.windowsOnly && platform !== 'win32') { skipped.push({ repo: f.repo, reason: 'windows only' }); continue; }
    if (f.repo.startsWith('secrets/') && !includeSecrets) { authRequirements.push({ repo: f.repo, adapterId: f.repo.split('/')[1], kind: 'login' }); continue; }
    const live = expand(f.live);
    if (!existsSync(live)) {
      if (f.optional) { entries.push({ repo: f.repo, bytes: null }); continue; }
      failures.push({ repo: f.repo, reason: 'missing live source ' + f.live });
      continue;
    }
    try { take(f.repo, live, Boolean(f.rewritePaths), f.omit, f.only, Boolean(f.keyMaterial)); } catch (e) { failures.push({ repo: f.repo, reason: e.code ?? e.message }); }
  }
  for (const d of profile.dirs ?? []) {
    if (d.repo.startsWith('secrets/') && !includeSecrets) { authRequirements.push({ repo: d.repo, adapterId: d.repo.split('/')[1], kind: 'login' }); continue; }
    const live = expand(d.live);
    if (!existsSync(live)) { if (!d.optional) failures.push({ repo: d.repo, reason: 'missing live directory ' + d.live }); continue; }
    try {
      for (const rel of listTree(live, d.include)) take(path.posix.join(d.repo, rel.split(path.sep).join('/')), path.join(live, rel), TEXT_EXTENSIONS.has(path.extname(rel).toLowerCase()), [], [], Boolean(d.keyMaterial));
    } catch (e) { failures.push({ repo: d.repo, reason: e.code ?? e.message }); }
  }
  // The snapshot is coherent only if every captured file still holds what was read once all of
  // them have been read. A file that moved is read again, at most retries times, then it is a
  // conflict and leaves the snapshot.
  for (let round = 0; ; round++) {
    const moved = entries.filter((e) => e.live && fingerprint(e.live, io) !== e.seen);
    if (!moved.length) break;
    for (const e of moved) entries.splice(entries.indexOf(e), 1);
    if (round >= retries) { for (const e of moved) conflicts.push({ repo: e.repo, reason: 'changed while the save was taken' }); break; }
    for (const e of moved) { try { take(e.repo, e.live, e.rewrite, e.omit, e.only, e.keyMaterial); } catch (err) { failures.push({ repo: e.repo, reason: err.code ?? err.message }); } }
  }
  return { entries, conflicts, refused, failures, authRequirements, skipped, lists, dataRoot, home, records, policy };
}

async function withRecords(prepared) {
  const { records, policy } = prepared;
  if (records && policy?.collection === 'enabled') {
    const collected = await collectRecords({ ...records, policy });
    for (const f of collected.failures) prepared.failures.push({ repo: 'records/' + f.source, reason: f.code });
    for (const r of collected.records) prepared.entries.push({ repo: path.posix.join('records', r.source, path.basename(r.file)), bytes: readFileSync(r.file) });
  }
  return preview(prepared);
}

// Dotted numeric versions compare field by field; a version with any other field never counts as newer.
function newer(a, b) {
  const x = a.split('.'), y = b.split('.');
  if (![...x, ...y].every((f) => /^\d+$/.test(f))) return false;
  for (let i = 0; i < Math.max(x.length, y.length); i++) { const d = Number(x[i] ?? 0) - Number(y[i] ?? 0); if (d) return d > 0; }
  return false;
}

function currentManifest(dataRoot) {
  return JSON.parse(readFileSync(path.join(dataRoot, 'manifest.json'), 'utf8'));
}

// lists are keyed by dotted manifest path (npmGlobals, claudePlugins.enabled, packageLists.uvTools).
const listAt = (manifest, key) => key.split('.').reduce((o, k) => (o && typeof o === 'object' ? o[k] : undefined), manifest);
function setListAt(manifest, key, values) {
  const parts = key.split('.');
  let o = manifest;
  for (const k of parts.slice(0, -1)) o = o[k] ??= {};
  o[parts.at(-1)] = values;
}
// A list compares as a set, so the order a person or snapshot.ps1 wrote is no change; a list that
// changed keeps its remaining entries where they were and adds the new ones sorted at the end.
// An entry that is an object (a keepRunning program) compares by its JSON text.
const listKey = (v) => (v !== null && typeof v === 'object' ? JSON.stringify(v) : v);
function nextList(now, values) {
  const want = new Map(values.map((v) => [listKey(v), v]));
  const have = new Set(now.map(listKey));
  const kept = now.filter((v) => want.has(listKey(v)));
  const added = [...want.keys()].filter((k) => !have.has(k)).sort().map((k) => want.get(k));
  const seen = new Set();
  return [...kept, ...added].filter((v) => !seen.has(listKey(v)) && seen.add(listKey(v)));
}
const listHas = (list, v) => list.some((x) => listKey(x) === listKey(v));

// The diff against the data root and its digest; the digest is what a person approves.
// A held entry is a record the person keeps in the data root itself (an identity or login
// register), so it is compared with its committed copy: committed holds that blob's sha256, or
// null when git has never tracked it.
export function preview(prepared) {
  const changes = [];
  for (const e of prepared.entries) {
    const target = targetIn(prepared.dataRoot, e.repo);
    const before = e.held ? e.committed : existsSync(target) ? sha256(readFileSync(target)) : null;
    const after = e.bytes === null ? null : sha256(e.bytes);
    if (before !== after) changes.push({ path: e.repo, before, after });
  }
  const manifest = currentManifest(prepared.dataRoot);
  const listChanges = [];
  for (const [key, values] of Object.entries(prepared.lists)) {
    const now = Array.isArray(listAt(manifest, key)) ? listAt(manifest, key) : [];
    const next = nextList(now, values);
    const removed = now.filter((v) => !listHas(next, v));
    const added = next.filter((v) => !listHas(now, v));
    if (removed.length || added.length) listChanges.push({ key, removed, added });
  }
  // A tool pin is the version load installs, so a pinned tool this machine runs at a newer version
  // moves its pin there. A tool not pinned here, not seen running, or seen at an older version keeps
  // its pin: a shell started before an update still resolves the old binary on its inherited PATH.
  const pinChanges = [];
  for (const t of manifest.tools ?? []) {
    const to = prepared.pins?.[t.id];
    if (t.version && to && newer(to, t.version)) pinChanges.push({ id: t.id, from: t.version, to });
  }
  const blocked = prepared.conflicts.length + prepared.refused.length + prepared.failures.length > 0;
  const body = { changes: changes.sort((a, b) => a.path.localeCompare(b.path)), listChanges, ...(pinChanges.length ? { pinChanges } : {}), authRequirements: prepared.authRequirements, blocked };
  prepared.preview = { pinChanges, ...body, digest: digest(body), conflicts: prepared.conflicts, refused: prepared.refused, failures: prepared.failures };
  prepared.status = blocked ? (prepared.conflicts.length ? 'conflict' : 'failed') : changes.length + listChanges.length + pinChanges.length ? 'needs-consent' : 'satisfied';
  return prepared;
}

export function commitSave(prepared, { approval }) {
  if (prepared.preview.blocked) throw new SaveError('blocked', 'the save has conflicts or refused files and cannot be committed');
  if (approval !== prepared.preview.digest) throw new SaveError('approval-mismatch', 'approval does not name this preview');
  const now = preview({ ...prepared, preview: null });
  if (now.preview.digest !== prepared.preview.digest) throw new SaveError('stale-preview', 'the data root changed since the preview; prepare again');
  const written = [];
  for (const e of prepared.entries) {
    if (e.held) { if (sha256(e.bytes) !== e.committed) written.push(e.repo); continue; }
    const target = targetIn(prepared.dataRoot, e.repo);
    const want = e.bytes === null ? null : sha256(e.bytes);
    const have = existsSync(target) ? sha256(readFileSync(target)) : null;
    if (want === have) continue;
    if (e.bytes === null) rmSync(target, { force: true });
    else writeAtomic(target, e.bytes);
    written.push(e.repo);
  }
  if (prepared.preview.listChanges.length || prepared.preview.pinChanges.length) {
    const file = path.join(prepared.dataRoot, 'manifest.json');
    const manifest = currentManifest(prepared.dataRoot);
    for (const { key } of prepared.preview.listChanges) setListAt(manifest, key, nextList(Array.isArray(listAt(manifest, key)) ? listAt(manifest, key) : [], prepared.lists[key]));
    for (const { id, to } of prepared.preview.pinChanges) for (const t of manifest.tools ?? []) if (t.id === id) t.version = to;
    writeAtomic(file, JSON.stringify(manifest, null, 2) + '\n');
    written.push('manifest.json');
  }
  return { status: written.length ? 'changed' : 'satisfied', written };
}
