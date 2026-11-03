// Reading a person's session records is opt-in, windowed and incremental.
// Nothing here runs unless the machine's local policy says collection is enabled; with it
// disabled no source directory is listed and no file is opened, in this process or the next.
// The window is whole UTC days counted back from the start of the current UTC day, so two
// machines with the same profile on the same date draw the same boundary, and a file older
// than it is judged by its metadata alone and never opened. A cache keyed by each file's size
// and modification time means an unchanged file is never parsed twice, and changing the
// selection (sources, roots or window) discards the cache.
import { createHash } from 'node:crypto';
import nodeFs from 'node:fs/promises';
import path from 'node:path';

export const DAY_MS = 86_400_000;

export function windowBoundary({ maxAgeDays, now }) {
  if (!Number.isInteger(maxAgeDays) || maxAgeDays < 1) throw new Error('maxAgeDays must be a positive integer');
  const d = new Date(now);
  return Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()) - maxAgeDays * DAY_MS;
}

export function defaultStateRoot(env = process.env, platform = process.platform) {
  if (env.AGENV_STATE_ROOT) return env.AGENV_STATE_ROOT;
  if (platform === 'win32' && env.LOCALAPPDATA) return path.join(env.LOCALAPPDATA, 'show-me-the-env');
  if (env.XDG_STATE_HOME) return path.join(env.XDG_STATE_HOME, 'show-me-the-env');
  const home = env.HOME ?? env.USERPROFILE;
  if (!home) throw new Error('no state root: set AGENV_STATE_ROOT');
  return path.join(home, '.local', 'state', 'show-me-the-env');
}

// A missing or unreadable policy is the disabled policy.
export async function readPolicy(stateRoot, io = nodeFs) {
  try {
    const p = JSON.parse(await io.readFile(path.join(stateRoot, 'policy.json'), 'utf8'));
    return { collection: p.collection === 'enabled' ? 'enabled' : 'disabled' };
  } catch {
    return { collection: 'disabled' };
  }
}

export async function writePolicy(stateRoot, policy, io = nodeFs) {
  await io.mkdir(stateRoot, { recursive: true });
  await io.writeFile(path.join(stateRoot, 'policy.json'), JSON.stringify({ schemaVersion: 1, collection: policy.collection === 'enabled' ? 'enabled' : 'disabled' }) + '\n');
}

// Session files carry their identity somewhere in their lines, not always at the start, so
// the whole file is read and the first identity found wins.
export function recordIdentity(text) {
  for (const line of text.split(/\r?\n/)) {
    if (!line.trim()) continue;
    let obj;
    try { obj = JSON.parse(line); } catch { continue; }
    const id = (obj?.type === 'session_meta' && obj.payload?.id) || obj?.sessionId || obj?.session_id;
    if (typeof id === 'string' && id) return id;
  }
  return 'sha256:' + createHash('sha256').update(text).digest('hex');
}

async function resolveRoots(source, env, io) {
  const named = [...(source.roots ?? [])];
  if (source.envVar && env[source.envVar]) named.push(path.join(env[source.envVar], source.envSubdir ?? ''));
  const out = [];
  const seen = new Set();
  for (const r of named) {
    if (!path.isAbsolute(r)) continue;
    let real;
    try { real = await io.realpath(r); } catch { continue; }
    const key = process.platform === 'win32' ? real.toLowerCase() : real;
    if (!seen.has(key)) { seen.add(key); out.push(real); }
  }
  return out;
}

async function walk(dir, io, pattern, out) {
  for (const entry of await io.readdir(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) await walk(full, io, pattern, out);
    else if (entry.isFile() && pattern.test(entry.name)) out.push(full);
  }
}

export async function collectRecords({ sources, window, now, policy, env = process.env, cache = { selection: null, files: {} }, io = nodeFs }) {
  if (policy?.collection !== 'enabled') return { status: 'disabled', records: [], failures: [], parsed: 0, cacheHits: 0, cache };
  const boundary = windowBoundary({ maxAgeDays: window.maxAgeDays, now });
  const resolved = [];
  for (const s of sources) resolved.push({ id: s.id, pattern: s.pattern ?? /\.jsonl$/, roots: await resolveRoots(s, env, io) });
  const selection = createHash('sha256').update(JSON.stringify({ boundary, sources: resolved.map((s) => [s.id, String(s.pattern), s.roots]) })).digest('hex');
  const files = cache.selection === selection ? cache.files : {};
  const next = { selection, files: {} };
  const records = [];
  const failures = [];
  const identities = new Set();
  let parsed = 0;
  let cacheHits = 0;
  for (const s of resolved) {
    for (const root of s.roots) {
      const found = [];
      try { await walk(root, io, s.pattern, found); } catch (e) { failures.push({ source: s.id, root, code: e.code ?? 'error', message: e.message }); continue; }
      for (const file of found.sort()) {
        let st;
        try { st = await io.stat(file); } catch (e) { failures.push({ source: s.id, root, file, code: e.code ?? 'error', message: e.message }); continue; }
        if (st.mtimeMs < boundary) continue;
        const prior = files[file];
        let identity;
        if (prior && prior.size === st.size && prior.mtimeMs === st.mtimeMs) { identity = prior.identity; cacheHits++; }
        else {
          try { identity = recordIdentity(await io.readFile(file, 'utf8')); parsed++; } catch (e) { failures.push({ source: s.id, root, file, code: e.code ?? 'error', message: e.message }); continue; }
        }
        next.files[file] = { size: st.size, mtimeMs: st.mtimeMs, identity };
        if (identities.has(identity)) continue;
        identities.add(identity);
        records.push({ source: s.id, identity, file, size: st.size, mtimeMs: st.mtimeMs });
      }
    }
  }
  return { status: failures.length ? 'failed' : 'satisfied', boundary, records, failures, parsed, cacheHits, cache: next };
}
