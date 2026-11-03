// agenv init: start a profile, or read what this machine lacks when there is none. With a data
// root that has no manifest it writes an empty one, holding only the tools selected; without a
// data root it changes nothing and recommends the prerequisites the inventory does not find.
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { builtinRegistry, inspect } from '../inventory.mjs';
import { EXIT } from '../schema.mjs';
import { UsageError } from './context.mjs';

const PREREQUISITES = ['git', 'node', 'pwsh'];

export async function init(values, m) {
  const select = values.select ? values.select.split(',').map((s) => s.trim()).filter(Boolean) : [];
  const registry = builtinRegistry();
  for (const id of select) if (!registry.get(id)) throw new UsageError('unknown tool for --select: ' + id + ' (known: ' + registry.ids().join(', ') + ')');
  const inventory = await inspect({ registry, select: [...new Set([...PREREQUISITES, ...select])], ctx: { env: m.env, platform: m.platform, home: m.home } });
  const missing = inventory.tools.filter((t) => !t.installed).map((t) => t.id);
  const recommendations = missing.map((id) => ({ id, reason: PREREQUISITES.includes(id) ? 'agenv needs it to restore a profile' : 'selected' }));
  if (!values['data-root']) return { status: 'satisfied', exitCode: EXIT.ok, recommendations, lines: recommendations.length ? recommendations.map((r) => 'install ' + r.id + ': ' + r.reason) : ['every prerequisite is installed'] };
  const dataRoot = path.resolve(values['data-root']);
  const manifest = path.join(dataRoot, 'manifest.json');
  if (existsSync(manifest)) return { status: 'satisfied', exitCode: EXIT.ok, dataRoot, recommendations, lines: ['a profile already exists at ' + dataRoot] };
  const versions = Object.fromEntries(inventory.tools.filter((t) => t.route?.version).map((t) => [t.id, t.route.version]));
  const tools = select.map((id) => (versions[id] ? { id, version: versions[id] } : { id }));
  mkdirSync(dataRoot, { recursive: true });
  writeFileSync(manifest, JSON.stringify({ files: [], dirs: [], tools }, null, 2) + '\n');
  return { status: 'changed', exitCode: EXIT.ok, dataRoot, recommendations, lines: ['created ' + manifest] };
}
