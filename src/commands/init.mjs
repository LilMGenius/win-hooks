// agenv init: start a profile, or read what this machine lacks when there is none. With a data
// root that has no manifest it writes an empty one, holding only the tools selected; without a
// data root it changes nothing and recommends the prerequisites the inventory does not find:
// git, since a profile is a git repository. Node and PowerShell are prerequisites only of tools
// that name them, and load plans them then.
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { builtinRegistry, inspect } from '../inventory.mjs';
import { explainChoices, recommend } from '../recommend.mjs';
import { EXIT } from '../schema.mjs';
import { UsageError } from './context.mjs';

const PREREQUISITES = ['git'];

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
  if (existsSync(manifest)) return { status: 'satisfied', exitCode: EXIT.ok, dataRoot, recommendations, ...extra, lines: ['a profile already exists at ' + dataRoot, ...notes] };
  const versions = Object.fromEntries(inventory.tools.filter((t) => t.route?.version).map((t) => [t.id, t.route.version]));
  const tools = select.map((id) => (versions[id] ? { id, version: versions[id] } : { id }));
  mkdirSync(dataRoot, { recursive: true });
  writeFileSync(manifest, JSON.stringify({ files: [], dirs: [], tools }, null, 2) + '\n');
  return { status: 'changed', exitCode: EXIT.ok, dataRoot, recommendations, ...extra, lines: ['created ' + manifest, ...notes] };
}
