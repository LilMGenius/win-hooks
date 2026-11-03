// Role-based suggestions (a terminal, a session tool) for this platform, read from
// adapters/recommendations.json, and the explanation for a chosen tool agenv cannot install here.
// Both are read-only: a suggestion never replaces what the person chose, and an unsupported choice
// is explained before any plan runs. A Windows role answered inside WSL reports whether WSL and a
// distribution are present, since enabling WSL is the person's step.
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { whichAll } from './adapters.mjs';
import { declarationFor, osOf } from './lifecycle.mjs';
import { run } from './runtime.mjs';

const CATALOG = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'adapters', 'recommendations.json');
export const loadRecommendations = () => JSON.parse(readFileSync(CATALOG, 'utf8'));

// wsl.exe -l -q prints one distribution per line in UTF-16LE; no wsl.exe or no line means none.
export async function wslState(ctx) {
  if (ctx.wsl) return ctx.wsl;
  const [exe] = await whichAll('wsl', { env: ctx.env ?? process.env, platform: 'win32' });
  if (!exe) return { present: false, distributions: [] };
  const r = await run({ executable: exe, args: ['-l', '-q'], env: ctx.env ?? process.env, timeoutMs: 30_000 });
  const raw = Buffer.from(r.stdout.text, 'utf8').includes(0) ? r.stdout.text.replace(/\u0000/g, '') : r.stdout.text;
  const distributions = r.status === 'satisfied' ? raw.split(/\r?\n/).map((l) => l.replace(/\0/g, '').trim()).filter(Boolean) : [];
  return { present: true, distributions };
}

export async function recommend({ roles, registry, ctx, catalog = loadRecommendations() }) {
  const os = osOf(ctx.platform);
  const out = [];
  for (const role of roles) {
    const entry = catalog.roles[role]?.[os];
    if (!entry) { out.push({ role, status: 'unknown-role', why: 'no role named ' + role + ' (known: ' + Object.keys(catalog.roles).join(', ') + ')' }); continue; }
    const item = { role, recommend: entry.recommend, why: entry.why };
    if (entry.recommend) item.installed = Boolean((await registry.get(entry.recommend).detect(ctx)).installed);
    if (entry.via === 'wsl') {
      const wsl = await wslState(ctx);
      item.via = 'wsl';
      item.wsl = wsl;
      if (!wsl.present || !wsl.distributions.length) item.next = 'WSL ' + (wsl.present ? 'has no distribution' : 'is not installed') + '; turning it on is your step (wsl --install, then a restart), after which agenv can manage the distribution as Linux';
    }
    out.push(item);
  }
  return out;
}

// For each chosen tool agenv has no install route for here: the reason, before anything runs.
export function explainChoices({ ids, registry, platform }) {
  const out = [];
  for (const id of ids) {
    const adapter = registry.get(id);
    if (!adapter?.lifecycle) continue;
    const d = declarationFor(adapter, 'install', platform);
    if (!d.supported) out.push({ id, status: d.kind === 'not-applicable' ? 'not-applicable' : 'unsupported', reason: d.reason, source: d.source });
  }
  return out;
}

