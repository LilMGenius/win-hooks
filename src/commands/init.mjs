// agenv init: start a profile, or read what this machine lacks when there is none. With a data
// root that has no manifest it writes an empty one, holding only the tools selected; without a
// data root it changes nothing and recommends the prerequisites the inventory does not find:
// git, since a profile is a git repository. Node and PowerShell are prerequisites only of tools
// that name them, and load plans them then.
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { builtinRegistry, inspect } from '../inventory.mjs';
import { profileEntries } from '../profiles/files.mjs';
import { explainChoices, recommend } from '../recommend.mjs';
import { EXIT } from '../schema.mjs';
import { UsageError } from './context.mjs';

const PREREQUISITES = ['git'];

// An existing manifest with more tools selected: each new tool agenv can install is pinned at the
// version this machine runs, a tool already pinned keeps its pin, and every selected tool brings
// the settings files its adapter owns; everything else the manifest holds is kept. A tool not
// installed here brings only its settings files, which save captures when they exist.
export function withTools(manifest, ids, inventory, installable = () => true) {
  const seen = new Map(inventory.tools.map((t) => [t.id, t]));
  const pinned = new Set((manifest.tools ?? []).map((t) => t.id));
  const tools = [...(manifest.tools ?? []), ...ids.filter((id) => !pinned.has(id) && installable(id) && seen.get(id)?.installed).map((id) => (seen.get(id).route?.version ? { id, version: seen.get(id).route.version } : { id }))].sort((a, b) => a.id.localeCompare(b.id));
  const add = profileEntries(ids);
  const merge = (have = [], more) => [...have, ...more.filter((e) => !have.some((h) => h.repo === e.repo))].sort((a, b) => a.repo.localeCompare(b.repo));
  return { ...manifest, files: merge(manifest.files, add.files), dirs: merge(manifest.dirs, add.dirs), tools };
}

// A new profile manifest: the selected tools at the versions this machine runs, the settings files
// their adapters own (adapters/profile-files.json), and CLI_PROXY_API_HOME as this machine sets it,
// with the home path as a token.
export function writeProfile({ dataRoot, select, inventory, env, home, installable = () => true, defaultVersion = () => null }) {
  const versions = Object.fromEntries(inventory.tools.filter((t) => t.route?.version).map((t) => [t.id, t.route.version]));
  // A tool this machine runs is pinned at its version; one it lacks at the version its adapter names.
  const tools = select.filter(installable).map((id) => { const v = versions[id] ?? defaultVersion(id); return v ? { id, version: v } : { id }; });
  const { files, dirs } = profileEntries(select);
  const proxy = env.CLI_PROXY_API_HOME && select.includes('cli-proxy-api') ? { env: { CLI_PROXY_API_HOME: env.CLI_PROXY_API_HOME.split(home).join('{HOME}') } } : {};
  mkdirSync(dataRoot, { recursive: true });
  const file = path.join(dataRoot, 'manifest.json');
  writeFileSync(file, JSON.stringify({ files, dirs, tools, ...proxy }, null, 2) + '\n');
  return file;
}

export async function init(values, m) {
  const select = values.select ? values.select.split(',').map((s) => s.trim()).filter(Boolean) : [];
  const registry = await builtinRegistry();
  for (const id of select) if (!registry.get(id)) throw new UsageError('unknown tool for --select: ' + id + ' (known: ' + registry.ids().join(', ') + ')');
  const inventory = await inspect({ registry, select: [...new Set([...PREREQUISITES, ...select])], ctx: { env: m.env, platform: m.platform, home: m.home } });
  const missing = inventory.tools.filter((t) => !t.installed).map((t) => t.id);
  const ctx = { env: m.env, platform: m.platform, home: m.home };
  const roles = values.role ? await recommend({ roles: values.role.split(',').map((s) => s.trim()).filter(Boolean), registry, ctx }) : [];
  // A chosen tool with no install route here is explained, never recommended for install.
  const unsupported = explainChoices({ ids: select, registry, platform: m.platform });
  const blocked = new Set(unsupported.map((u) => u.id));
  const recommendations = missing.filter((id) => !blocked.has(id)).map((id) => ({ id, reason: PREREQUISITES.includes(id) ? 'a profile is a git repository' : 'selected' }));
  const notes = [
    ...roles.map((r) => r.role + ': ' + (r.recommend ? r.recommend + (r.installed ? ' (installed)' : '') + ', ' : 'nothing to install here, ') + r.why + (r.next ? '; ' + r.next : '')),
    ...unsupported.map((u) => u.id + ' cannot be installed on this platform: ' + u.reason),
  ];
  const extra = { roles, unsupported };
  if (!values['data-root']) return { status: 'satisfied', exitCode: EXIT.ok, recommendations, ...extra, lines: [...(recommendations.length ? recommendations.map((r) => 'install ' + r.id + ': ' + r.reason) : ['every prerequisite is installed']), ...notes] };
  const dataRoot = path.resolve(values['data-root']);
  const manifest = path.join(dataRoot, 'manifest.json');
  if (existsSync(manifest)) return { status: 'satisfied', exitCode: EXIT.ok, dataRoot, existing: true, recommendations, ...extra, lines: ['a profile already exists at ' + dataRoot, ...notes] };
  const defaultVersion = (id) => registry.get(id)?.defaultVersion ?? null;
  writeProfile({ dataRoot, select, inventory, env: m.env, home: m.home, defaultVersion });
  const unpinned = select.filter((id) => registry.get(id)?.lifecycle && !inventory.tools.find((t) => t.id === id)?.route?.version && !defaultVersion(id));
  return { status: 'changed', exitCode: EXIT.ok, dataRoot, existing: false, unpinned, recommendations, ...extra, lines: ['created ' + manifest, ...notes, ...unpinned.map((id) => id + ' has no version to pin: it is not installed here and agenv names none; add a "version" for it in manifest.json before a load installs it')] };
}
