// The creator profile catalog: profiles/index.json lists each public profile in the repository,
// and every entry is checked before anything reads it. A profile must pass its schema and the
// private-data scan; every tool it names must have a registered adapter; the support it claims is
// recomputed from adapters' support cells, so an entry cannot overstate it; and authorship follows
// the creator's approval: a profile its creator has not approved is labeled community-inspired and
// cannot claim to be the creator's original. Popularity is never a repository star count: an entry
// may name a GitHub Discussion whose reactions a reader can look up, nothing more.
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { sha256 } from '../canonical.mjs';
import { supportCell } from '../inventory.mjs';
import { parse } from '../schema.mjs';
import { scanPublic } from './export.mjs';

export const CATALOG_ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', '..', 'profiles');
const ENTRY_KEYS = ['id', 'path', 'creator', 'authorshipKind', 'creatorApproved', 'label', 'revision', 'compatibility', 'discussion'];

export class CatalogError extends Error {
  constructor(problems) { super(problems.map((p) => p.entry + ': ' + p.code + ' ' + p.detail).join('; ')); this.code = 'invalid-catalog'; this.problems = problems; this.exitCode = 2; }
}

// What a profile can do on each of its platforms, from the adapters' own cells: per tool, the
// support of the install operation there.
export function compatibilityOf(profile, support) {
  const out = {};
  for (const p of profile.platforms) {
    const key = p.os + '-' + p.arch;
    out[key] = Object.fromEntries(profile.tools.map((t) => [t.id, supportCell(support, { adapter: t.id, os: p.os, arch: p.arch, operation: 'install' }).status]));
  }
  return out;
}

// How much a support status claims, so a recorded status can be compared with the current one.
const RANK = { unsupported: 0, 'not-applicable': 0, unverified: 1, experimental: 2, verified: 3 };

// Each recorded status that claims more than the adapter's support cells now give. A recorded
// status below the current one is only out of date, which the next export refreshes; it never
// promises more than the evidence.
export function overstatements(recorded, actual) {
  const out = [];
  for (const [platform, tools] of Object.entries(actual)) for (const [tool, status] of Object.entries(tools)) {
    const claimed = recorded?.[platform]?.[tool];
    if (claimed === undefined) out.push(platform + ' ' + tool + ' has no recorded support');
    else if ((RANK[claimed] ?? 99) > RANK[status]) out.push(platform + ' ' + tool + ' claims ' + claimed + ', the cells give ' + status);
  }
  for (const platform of Object.keys(recorded ?? {})) if (!actual[platform]) out.push(platform + ' is not a platform of the profile');
  return out;
}

export function readIndex(root = CATALOG_ROOT) {
  return JSON.parse(readFileSync(path.join(root, 'index.json'), 'utf8'));
}

// Every problem with the catalog, or none. registry and support are the live adapter registry and
// support table, so removing an adapter or a cell is caught by the entries that depend on it.
export function checkCatalog({ registry, support, root = CATALOG_ROOT, index = readIndex(root) }) {
  const problems = [];
  const bad = (entry, code, detail) => problems.push({ entry, code, detail });
  if (index.schemaVersion !== 1 || !Array.isArray(index.profiles)) { bad('index', 'invalid-index', 'needs schemaVersion 1 and a profiles list'); return problems; }
  const ids = new Set();
  for (const e of index.profiles) {
    const name = e?.id ?? '?';
    for (const k of Object.keys(e ?? {})) if (!ENTRY_KEYS.includes(k)) bad(name, 'unknown-field', k);
    if (ids.has(name)) bad(name, 'duplicate-id', name);
    ids.add(name);
    const rel = String(e.path ?? '');
    const file = path.resolve(root, rel);
    if (!/^[a-z0-9][a-z0-9-]*\/profile\.json$/.test(rel) || !file.startsWith(path.resolve(root) + path.sep)) { bad(name, 'traversal', rel); continue; }
    if (!existsSync(file)) { bad(name, 'missing-file', rel); continue; }
    const bytes = readFileSync(file);
    let profile;
    try { profile = parse('profile', JSON.parse(bytes.toString('utf8'))); } catch (err) { bad(name, 'invalid-profile', err.message); continue; }
    for (const f of scanPublic(profile)) bad(name, 'private-data', f.kind + ' at ' + f.at);
    if (profile.id !== name) bad(name, 'id-mismatch', profile.id);
    if (e.revision?.path !== rel || e.revision?.digest !== sha256(bytes)) bad(name, 'stale-revision', 'the recorded digest does not name the file');
    if (e.creator !== profile.creator) bad(name, 'forged-authorship', 'index creator ' + e.creator + ' differs from the profile creator ' + profile.creator);
    if (e.authorshipKind !== profile.authorshipKind) bad(name, 'forged-authorship', 'index authorship differs from the profile');
    if (e.creatorApproved !== true) {
      if (e.label !== 'community-inspired') bad(name, 'forged-authorship', 'a profile its creator has not approved is labeled community-inspired');
      if (profile.authorshipKind === 'original') bad(name, 'forged-authorship', 'an unapproved profile cannot claim to be the creator original');
    } else if (e.label !== 'creator') bad(name, 'forged-authorship', 'an approved profile is labeled creator');
    for (const t of profile.tools) if (!registry.get(t.id)) bad(name, 'unregistered-adapter', t.id);
    for (const id of Object.keys(profile.settings)) if (!profile.tools.some((t) => t.id === id)) bad(name, 'orphan-settings', id);
    const actual = compatibilityOf(profile, support);
    for (const o of overstatements(e.compatibility, actual)) bad(name, 'overstated-support', o);
    if (e.discussion !== undefined && !(Number.isInteger(e.discussion) && e.discussion > 0)) bad(name, 'invalid-discussion', String(e.discussion));
  }
  return problems;
}

// The checked catalog for readers (CLI and UI): each entry with its profile. Throws when any
// entry fails, so nothing reads an unchecked profile.
export function loadCatalog({ registry, support, root = CATALOG_ROOT }) {
  const index = readIndex(root);
  const problems = checkCatalog({ registry, support, root, index });
  if (problems.length) throw new CatalogError(problems);
  return index.profiles.map((e) => ({ ...e, profile: JSON.parse(readFileSync(path.join(root, e.path), 'utf8')) }));
}

// The index entry for a profile file, with its revision and support recomputed.
export function indexEntry({ profile, bytes, rel, creatorApproved, support, discussion }) {
  return { id: profile.id, path: rel, creator: profile.creator, authorshipKind: profile.authorshipKind, creatorApproved, label: creatorApproved ? 'creator' : 'community-inspired', revision: { path: rel, digest: sha256(bytes) }, compatibility: compatibilityOf(profile, support), ...(discussion ? { discussion } : {}) };
}

