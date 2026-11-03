// Read-only inventory of the tools a profile selects. Only selected adapters run; a broad gap
// inventory is an explicit request, and even then an adapter that reads a person's records
// (browser history, session transcripts) runs only when selected by id. A tool whose detection
// fails stays in the report with its cause while the others complete, and the inventory as a
// whole then reports failure.
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { OPERATIONS, SENSITIVE_CAPABILITIES, commandAdapter, createRegistry } from './adapters.mjs';
import { EXIT } from './schema.mjs';

const ADAPTER_DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'adapters');
export const SUPPORT_STATUSES = Object.freeze(['verified', 'experimental', 'unsupported', 'not-applicable', 'unverified']);

export function builtinRegistry(extra = []) {
  const catalog = JSON.parse(readFileSync(path.join(ADAPTER_DIR, 'catalog.json'), 'utf8'));
  return createRegistry([...catalog.adapters.map((spec) => commandAdapter(spec)), ...extra]);
}

export function loadSupport() {
  return JSON.parse(readFileSync(path.join(ADAPTER_DIR, 'support.json'), 'utf8'));
}

// The most specific matching cell wins; a cell with no match is unverified, never assumed.
export function supportCell(support, { adapter, os, arch, operation }) {
  const want = { adapter, os, arch, operation };
  let best = null;
  let bestScore = -1;
  for (const cell of support.cells) {
    const keys = Object.keys(want);
    if (!keys.every((k) => cell[k] === '*' || cell[k] === want[k])) continue;
    const score = keys.filter((k) => cell[k] !== '*').length;
    if (score > bestScore) { best = cell; bestScore = score; }
  }
  return best ? { status: best.status, reason: best.reason, evidence: best.evidence ?? null } : { ...support.default, evidence: null };
}

export async function inspect({ registry, select = [], gaps = false, ctx }) {
  const failures = [];
  const skipped = [];
  let ids;
  if (gaps) {
    ids = [];
    for (const id of registry.ids()) {
      const sensitive = registry.get(id).capabilities.filter((c) => SENSITIVE_CAPABILITIES.includes(c));
      if (sensitive.length && !select.includes(id)) skipped.push({ id, reason: 'reads ' + sensitive.join(', ') + '; select it by id to inspect it' });
      else ids.push(id);
    }
  } else ids = [...new Set(select)].sort();
  const tools = [];
  for (const id of ids) {
    const adapter = registry.get(id);
    if (!adapter) { failures.push({ id, code: 'unknown-adapter', message: 'no adapter named ' + id }); continue; }
    try {
      tools.push({ selected: select.includes(id), ...(await adapter.detect(ctx)) });
    } catch (e) {
      const failure = { id, code: e.code ?? 'detect-failed', message: e.message };
      failures.push(failure);
      tools.push({ id, selected: select.includes(id), installed: null, executable: null, reachable: null, authenticated: null, inferenceVerified: null, route: null, candidates: [], ambiguities: [], error: failure });
    }
  }
  const status = failures.length ? 'failed' : 'satisfied';
  return { schemaVersion: 1, kind: 'inventory', status, exitCode: failures.length ? EXIT.failure : EXIT.ok, tools, skipped, failures };
}

export { OPERATIONS };
