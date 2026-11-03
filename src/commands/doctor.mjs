// agenv doctor: a read-only report on this machine. It inventories the tools the profile names
// (or every known tool with --gaps), names an installer left running after its launcher died,
// checks that required commit signing can sign now, and lists saves still waiting for approval.
import { builtinRegistry, inspect } from '../inventory.mjs';
import { orphanedInstallers, processTable, signingCapability } from '../diagnostics.mjs';
import { listPending } from '../pending.mjs';
import { EXIT } from '../schema.mjs';
import { profileRoot } from './context.mjs';

export async function doctor(values, m) {
  let select = [];
  if (values['data-root'] || m.env.AGENV_DATA_ROOT) select = (profileRoot(values, m.env).profile.tools ?? []).map((t) => t.id);
  const registry = await builtinRegistry();
  const inventory = await inspect({ registry, select: select.filter((id) => registry.get(id)), gaps: Boolean(values.gaps), ctx: { env: m.env, platform: m.platform, home: m.home } });
  const table = await processTable({ platform: m.platform, env: m.env });
  const orphans = table.status === 'satisfied' ? orphanedInstallers(table.processes) : [];
  const git = inventory.tools.find((t) => t.id === 'git')?.route?.realPath ?? (await inspect({ registry, select: ['git'], ctx: { env: m.env, platform: m.platform, home: m.home } })).tools[0]?.route?.realPath;
  const gpg = (await inspect({ registry, select: ['gpg'], ctx: { env: m.env, platform: m.platform, home: m.home } })).tools[0]?.route?.realPath ?? null;
  const signing = git ? await signingCapability({ git, gpg, env: m.env }) : { status: 'unverified', reason: 'git not found' };
  const pending = listPending(m.stateRoot).map((p) => p.id);
  const problems = [...inventory.failures.map((f) => f.id + ': ' + f.message), ...orphans.map((o) => 'orphaned installer ' + o.name + ' pid ' + o.pid + ' (parent ' + o.parentPid + ' is gone); end it before installing an .msi'), ...(signing.status === 'unavailable' ? ['commit signing is required but cannot sign: ' + signing.reason] : []), ...(table.status !== 'satisfied' ? ['process list unavailable: ' + table.error] : [])];
  const lines = [
    ...(inventory.tools.length ? [] : ['no tools selected: name a profile with --data-root, or pass --gaps to inspect every known tool']),
    ...inventory.tools.map((t) => t.id + ': ' + (!t.installed ? 'not installed' : t.executable === true ? 'runs ' + (t.route.version ?? '') : t.executable === false ? 'installed, not runnable' : 'installed, not run') + (t.ambiguities.length ? ' [' + t.ambiguities.map((a) => a.kind).join(', ') + ']' : '')),
    ...problems,
    ...(pending.length ? ['saves waiting for approval: ' + pending.join(', ')] : []),
  ];
  const exitCode = problems.length ? EXIT.failure : EXIT.ok;
  return { status: problems.length ? 'failed' : 'satisfied', exitCode, inventory, orphans, signing, pending, lines };
}
