#!/usr/bin/env node
// Writes a creator profile into the catalog from a personal save, by allowlist (src/profiles/export.mjs):
//   node scripts/export-profile.mjs --manifest <save>/manifest.json --id <id> --creator <github login>
//     --workflow "<one line>" [--approved] [--platform windows-x64] [--version tool=x.y.z ...]
// Versions the save does not record are read from this machine's inventory or given with --version.
// It prints what it left out and why, refuses output the private-data scan flags, and recomputes
// the index entry, so the catalog check passes on what it writes.
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { builtinRegistry, inspect, loadSupport } from '../src/inventory.mjs';
import { exportProfile, profileBytes, scanPublic } from '../src/profiles/export.mjs';
import { CATALOG_ROOT, checkCatalog, indexEntry, readIndex } from '../src/profiles/catalog.mjs';

const { values } = parseArgs({ options: { manifest: { type: 'string' }, id: { type: 'string' }, creator: { type: 'string' }, workflow: { type: 'string' }, approved: { type: 'boolean' }, platform: { type: 'string', multiple: true }, version: { type: 'string', multiple: true }, root: { type: 'string' } } });
for (const k of ['manifest', 'id', 'creator', 'workflow']) if (!values[k]) { console.error('missing --' + k); process.exit(2); }
const root = values.root ? path.resolve(values.root) : CATALOG_ROOT;
const registry = await builtinRegistry();
const manifest = JSON.parse(readFileSync(values.manifest, 'utf8'));
const versions = Object.fromEntries((values.version ?? []).map((v) => v.split('=')));
const wanted = ['git', 'vscode', 'vscode-cli', 'claude-code', 'win-hooks'].filter((id) => !versions[id] && registry.get(id));
const seen = await inspect({ registry, select: wanted, ctx: { env: process.env, platform: process.platform, arch: process.arch, home: os.homedir() } });
for (const t of seen.tools) if (t.route?.version) versions[t.id] ??= t.route.version;
const platforms = (values.platform ?? ['windows-x64']).map((p) => { const [o, a] = p.split('-'); return { os: o, arch: a }; });
const { profile, omitted } = exportProfile({ manifest, versions, registry, id: values.id, creator: values.creator, intendedWorkflow: values.workflow, platforms });
const leaks = scanPublic(profile);
if (leaks.length) { console.error('refusing to write: ' + JSON.stringify(leaks)); process.exit(5); }
const rel = profile.id + '/profile.json';
const bytes = Buffer.from(profileBytes(profile));
mkdirSync(path.join(root, profile.id), { recursive: true });
writeFileSync(path.join(root, rel), bytes);
let index;
try { index = readIndex(root); } catch { index = { schemaVersion: 1, profiles: [] }; }
const support = loadSupport();
const entry = indexEntry({ profile, bytes, rel, creatorApproved: Boolean(values.approved), support });
index.profiles = [...index.profiles.filter((e) => e.id !== profile.id), entry].sort((a, b) => a.id.localeCompare(b.id));
writeFileSync(path.join(root, 'index.json'), JSON.stringify(index, null, 2) + '\n');
const problems = checkCatalog({ registry, support, root });
console.log(JSON.stringify({ wrote: rel, tools: profile.tools.map((t) => t.id + '@' + t.version), omitted, problems }, null, 2));
process.exit(problems.length ? 5 : 0);

