// The settings files each adapter owns (adapters/profile-files.json), as profile manifest entries.
// A secret file must sit under secrets/, the prefix save and load already keep out unless the person
// includes secrets, so the table cannot mark a credential as an ordinary file.
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { digest } from '../canonical.mjs';

const TABLE = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', '..', 'adapters', 'profile-files.json');

export function readProfileFiles(file = TABLE) {
  const t = JSON.parse(readFileSync(file, 'utf8'));
  for (const [id, v] of Object.entries(t.adapters)) for (const d of v.derived ?? []) if (!/^configs\/[A-Za-z0-9._/-]+$/.test(d.repo) || !d.reason) throw new Error(id + ': a derived entry names a configs/ path and why the adapter makes it again: ' + d.repo);
  for (const [id, v] of Object.entries(t.adapters)) for (const e of [...v.files, ...v.dirs]) {
    if (Boolean(e.secret) !== e.repo.startsWith('secrets/')) throw new Error(id + ': ' + e.repo + ' must sit under secrets/ exactly when it is a secret');
    if (!/^(configs|secrets)\/[A-Za-z0-9._/-]+$/.test(e.repo) || e.repo.includes('..')) throw new Error(id + ': not a profile path: ' + e.repo);
    if (!/^\{(HOME|CLI_PROXY_API_HOME)\}\//.test(e.live)) throw new Error(id + ': a live path starts at {HOME} or {CLI_PROXY_API_HOME}: ' + e.live);
    if (e.omit !== undefined && !(Array.isArray(e.omit) && e.omit.every((p) => /^[A-Za-z0-9_-]+(\.[A-Za-z0-9_-]+)*$/.test(p)))) throw new Error(id + ': omit lists dotted JSON field paths: ' + e.repo);
    if (e.appWrites !== undefined && !(e.appWrites && typeof e.appWrites === 'object' && (e.appWrites.generated === undefined || /^[A-Za-z0-9_-]+(\.[A-Za-z0-9_-]+)*$/.test(e.appWrites.generated)) && (e.appWrites.unordered ?? []).every((p) => /^[A-Za-z0-9_-]+(\.[A-Za-z0-9_-]+)*$/.test(p)))) throw new Error(id + ': appWrites names a generated array path and unordered array paths: ' + e.repo);
    if (e.only !== undefined && !(Array.isArray(e.only) && e.only.length && e.only.every((p) => /^[A-Za-z0-9_-]+(\.[A-Za-z0-9_-]+)*$/.test(p)))) throw new Error(id + ': only lists dotted JSON field paths: ' + e.repo);
  }
  return t.adapters;
}

// omit names the fields of a JSON settings file that belong to the machine or the person (a
// device id, payment cards), as dotted paths. Save removes them; load writes the profile's values
// and puts the machine's own back at those paths, so they never travel and are never overwritten.
const at = (p) => p.split('.');

export function stripPaths(text, paths) {
  const o = JSON.parse(text);
  for (const p of paths) {
    const k = at(p);
    let n = o;
    for (const s of k.slice(0, -1)) n = n !== null && typeof n === 'object' ? n[s] : undefined;
    if (n !== null && typeof n === 'object') delete n[k.at(-1)];
  }
  return JSON.stringify(o, null, 2) + '\n';
}

export function keepPaths(profileText, liveText, paths) {
  let live;
  try { live = JSON.parse(liveText); } catch { return profileText; }
  const o = JSON.parse(profileText);
  let kept = false;
  for (const p of paths) {
    const k = at(p);
    let v = live;
    for (const s of k) v = v !== null && typeof v === 'object' ? v[s] : undefined;
    if (v === undefined) continue;
    let n = o;
    for (const s of k.slice(0, -1)) { if (n[s] === null || typeof n[s] !== 'object') n[s] = {}; n = n[s]; }
    n[k.at(-1)] = v;
    kept = true;
  }
  return kept ? JSON.stringify(o, null, 2) + '\n' : profileText;
}

// only is the other direction, for a file that holds the person's own state beside the settings
// (Claude Code's ~/.claude.json keeps mcpServers next to the signed-in account): save keeps just
// those paths, and load writes them into the live file and leaves every other key as it is.
const read = (o, k) => k.reduce((v, s) => (v !== null && typeof v === 'object' ? v[s] : undefined), o);
const put = (o, k, v) => { let n = o; for (const s of k.slice(0, -1)) { if (n[s] === null || typeof n[s] !== 'object') n[s] = {}; n = n[s]; } n[k.at(-1)] = v; };

export function pickPaths(text, paths) {
  const o = JSON.parse(text);
  const out = {};
  for (const p of paths) { const v = read(o, at(p)); if (v !== undefined) put(out, at(p), v); }
  return JSON.stringify(out, null, 2) + '\n';
}

export function putPaths(profileText, liveText, paths) {
  let live;
  try { live = JSON.parse(liveText); } catch { return profileText; }
  if (live === null || typeof live !== 'object' || Array.isArray(live)) return profileText;
  const o = JSON.parse(profileText);
  for (const p of paths) { const v = read(o, at(p)); if (v !== undefined) put(live, at(p), v); }
  return JSON.stringify(live, null, 2) + '\n';
}

// Whether the live file already holds what the profile gives, compared as values: an app that
// rewrites its settings file in its own layout (Claude Code with ~/.claude.json) has not changed it.
const parsed = (text) => { try { return JSON.parse(text); } catch { return undefined; } };
export function sameAt(profileText, liveText, { only = [], omit = [] }) {
  const p = parsed(profileText);
  const l = parsed(liveText);
  if (p === undefined || l === undefined) return false;
  if (only.length) return only.every((x) => digest(read(p, at(x)) ?? null) === digest(read(l, at(x)) ?? null));
  return digest(JSON.parse(stripPaths(profileText, omit))) === digest(JSON.parse(stripPaths(liveText, omit)));
}

// Whether the live file is the profile's file plus what the app writes into it on its own (appWrites in
// adapters/profile-files.json): generated names an array of objects keyed by guid where the app adds the
// entries its own sources generate on this machine, each carrying source, and unordered names arrays
// the app writes in an order of its own (measured 2026-11-06: Windows Terminal adds the Developer shells
// of each machine's Visual Studio instance and rewrites keybindings in its own order on launch).
export function sameWithAppWrites(profileText, liveText, { generated, unordered = [] }) {
  const p = parsed(profileText);
  const l = parsed(liveText);
  if (p === undefined || l === undefined) return false;
  if (generated) {
    const mine = read(p, at(generated));
    const theirs = read(l, at(generated));
    if (Array.isArray(theirs)) {
      const kept = new Set((Array.isArray(mine) ? mine : []).map((e) => e?.guid));
      put(l, at(generated), theirs.filter((e) => !(e && typeof e === 'object' && e.source && !kept.has(e.guid))));
    }
  }
  for (const u of unordered) for (const o of [p, l]) { const v = read(o, at(u)); if (Array.isArray(v)) put(o, at(u), [...v].sort((a, b) => digest(a).localeCompare(digest(b)))); }
  return digest(p) === digest(l);
}

// The files and dirs a profile selecting these tools captures; the secret flag stays implied by
// the secrets/ prefix, as the profile manifest carries it, and appWrites stays with the adapter,
// which load reads by repo path.
export function profileEntries(ids, table = readProfileFiles()) {
  const strip = ({ secret, appWrites, ...e }) => e;
  const files = [];
  const dirs = [];
  for (const id of [...new Set(ids)].sort()) for (const k of ['files', 'dirs']) for (const e of table[id]?.[k] ?? []) (k === 'files' ? files : dirs).push(strip(e));
  return { files: files.sort((a, b) => a.repo.localeCompare(b.repo)), dirs: dirs.sort((a, b) => a.repo.localeCompare(b.repo)) };
}

