// agenv catalog: the creator profiles agenv ships, each checked before it is shown (schema,
// private-data scan, registered adapters, support recomputed from the adapters' cells, authorship
// matching the creator's approval). Read-only; adopting one is agenv adopt.
import { builtinRegistry, loadSupport } from '../inventory.mjs';
import { CatalogError, loadCatalog } from '../profiles/catalog.mjs';
import { EXIT } from '../schema.mjs';

const PLATFORM = { win32: 'windows', darwin: 'macos', linux: 'linux' };

// The view a reader (this command, the desktop window) gets of one entry.
export function catalogView(entry, { platform, arch }) {
  const here = PLATFORM[platform] + '-' + (arch === 'arm64' ? 'arm64' : 'x64');
  const p = entry.profile;
  return { id: entry.id, creator: entry.creator, label: entry.label, authorshipKind: entry.authorshipKind, intendedWorkflow: p.intendedWorkflow, license: p.license, platforms: p.platforms.map((x) => x.os + '-' + x.arch), runsHere: Boolean(entry.compatibility[here]), tools: p.tools.map((t) => ({ id: t.id, version: t.version, support: entry.compatibility[here]?.[t.id] ?? 'not-applicable' })), settings: p.settings, permissions: p.permissions, revision: entry.revision, discussion: entry.discussion ?? null };
}

export async function catalog(values, m) {
  const registry = await builtinRegistry();
  try {
    const entries = loadCatalog({ registry, support: loadSupport(), ...(m.catalogRoot ? { root: m.catalogRoot } : {}) }).map((e) => catalogView(e, m));
    const lines = entries.flatMap((e) => [e.id + ' by ' + e.creator + ' (' + e.label + ', ' + e.authorshipKind + ')' + (e.runsHere ? '' : ' - not for this platform'), '  ' + e.intendedWorkflow, '  tools: ' + e.tools.map((t) => t.id + ' ' + t.version + ' [' + t.support + ']').join(', '), '  asks for: ' + e.permissions.join(', ')]);
    return { status: 'satisfied', exitCode: EXIT.ok, entries, lines: lines.length ? lines : ['the catalog is empty'] };
  } catch (e) {
    if (e instanceof CatalogError) return { status: 'failed', exitCode: EXIT.failure, problems: e.problems, lines: e.problems.map((p) => p.entry + ': ' + p.code + ' - ' + p.detail) };
    throw e;
  }
}

