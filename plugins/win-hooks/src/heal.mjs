// Orchestration: the one code path every surface goes through - the plugin's
// own hooks, the CLI, and the slash commands.
//
// Two rules govern this file. It prints nothing itself: a UserPromptSubmit
// hook's stdout is injected into the model's context, so progress chatter
// would silently poison every prompt. The one place that is a feature rather
// than a hazard is session start, and only the CLI decides that, from
// --announce (CASE-32). And an environmental failure degrades to a no-op
// rather than breaking the session it exists to protect.

import { appendFileSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { newestMtime, readJson, writeJson, writeText } from './env.mjs';
import { HOSTS } from './hosts.mjs';
import { findIncompatible, patchAll } from './patch.mjs';
import { fixSettings, fixUserHooks } from './settings.mjs';
import { installedWinHooks, restoreStaleRoots, staleRoots } from './stale.mjs';
import { recordSkills, restoreSkills, staleSkills } from './skills.mjs';
import { verify } from './verify.mjs';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const TEMPLATE_CMD = join(ROOT, 'hooks/run-hook.cmd');

const stateFile = (host, name) => join(host.stateDir, name);

// Every skills root either host lists: a skill one host lost is linked to its
// install in any of them (CASE-37).
const SKILL_SOURCES = [...new Set(Object.values(HOSTS).flatMap((h) => h.skillRoots || []))];

function pointAtInstall(host, root) {
  if (!root || !existsSync(join(root, 'bin/win-hooks.mjs'))) return;
  const file = stateFile(host, 'root');
  const value = root.replace(/\\/g, '/') + '\n';
  try {
    try { if (readFileSync(file, 'utf8') === value) return; } catch { /* first write */ }
    mkdirSync(host.stateDir, { recursive: true });
    const tmp = file + '.' + process.pid;
    writeText(tmp, value);
    renameSync(tmp, file);
  } catch { /* a pointer is best effort; the npm CLI is also available */ }
}

// Filesystem-only: an observer outside the plugin cache can put back hooks
// that cannot dispatch their own repair. No host CLI, settings, or hook trust.
function maintainPluginRoots(host, { from = null, reap = true, capture = false } = {}) {
  const fixes = restoreStaleRoots(host, { reap, capture });
  pointAtInstall(host, installedWinHooks(host) ?? from);
  return fixes;
}

export function observePluginRoots(except = []) {
  return Object.values(HOSTS).filter((host) => !except.includes(host.id)).flatMap((host) => {
    try {
      return installedWinHooks(host) ? maintainPluginRoots(host) : [];
    } catch (e) {
      return [host.label + ' root repair failed - ' + e.message];
    }
  });
}

// Proof-of-run on disk. The happy path is silent, so without this a healthy
// run, a run killed by the session-start timeout, and a hook that never
// dispatched at all are indistinguishable. Kept to the last 50 lines.
function record(host, fields, name = 'last-run.log') {
  try {
    mkdirSync(host.stateDir, { recursive: true });
    const log = stateFile(host, name);
    const stamp = new Date().toISOString().replace(/\.\d+Z$/, '');
    const line = [stamp, ...Object.entries(fields).map(([k, v]) => k + '=' + v)].join('\t');
    appendFileSync(log, line + '\n');

    const lines = readFileSync(log, 'utf8').split('\n').filter(Boolean);
    if (lines.length > 50) writeFileSync(log, lines.slice(-50).join('\n') + '\n');
  } catch { /* never fail a session over telemetry */ }
}

export function watchPass(host, { starting, reap }) {
  const lines = maintainPluginRoots(host, { capture: true, reap });
  const file = 'root-watch.log';
  if (starting) record(host, { pid: process.pid, state: 'watching' }, file);
  for (const line of lines) record(host, { pid: process.pid, event: line }, file);
  return lines;
}

// Can this run be skipped? A plugin update reinstalls hooks.json in its
// unpatched form (CASE-13) after SessionStart has already fired, so the
// per-prompt guard is what re-heals mid-session (CASE-26).
//
// The guard must not enumerate: listing Codex plugins costs a subprocess plus a
// manifest read per plugin, far too much to pay on every prompt. So each full
// run records what it watched, and the guard only stats that list:
//
//   every hooks.json seen  - an update rewriting one moves its mtime
//   their parent dirs      - a hook file added or removed moves the dir's
//   the host registry      - a plugin installed, removed, or enabled moves it
//
// Anything newer than the stamp means there may be work, and only then is the
// real scan run. A false positive costs one full heal; there is no false
// negative, since nothing can change a hooks.json without moving one of these.
const watchList = (host, plugins) =>
  [...new Set([...host.registry, ...plugins.flatMap((p) => [p.hooksFile, dirname(p.hooksFile)])])];

function unchanged(host) {
  const stamp = newestMtime([stateFile(host, 'stamp')]);
  const watched = readJson(stateFile(host, 'seen.json'));
  if (!stamp || !watched.ok || !Array.isArray(watched.data)) return false;
  return newestMtime(watched.data) <= stamp;
}

// The stamp is written last, after every hooks.json this run rewrote, so a
// repair never re-triggers itself on the next prompt.
const commit = (host, plugins) => {
  try {
    mkdirSync(host.stateDir, { recursive: true });
    writeJson(stateFile(host, 'seen.json'), watchList(host, plugins));
    writeFileSync(stateFile(host, 'stamp'), '');
  } catch { /* best effort */ }
};

// Scan, patch, and verify one host. Returns a summary; prints nothing.
export function heal(hostId, { changedOnly = false } = {}) {
  const host = HOSTS[hostId];
  const started = Date.now();
  // Before the guard: an upgrade run by another process moves nothing the
  // guard watches. A prompt can restore roots, but only full passes consult
  // the process table to retire them (CASE-36).
  const restored = [...maintainPluginRoots(host, { from: ROOT, reap: !changedOnly }), ...restoreSkills(host, SKILL_SOURCES)];
  recordSkills(host);
  if (changedOnly && unchanged(host)) {
    if (!restored.length) return null;
    record(host, { dur: (Date.now() - started) + 'ms', restored: restored.length });
    return { host, scanned: 0, patched: [], failed: [], settings: [], issues: [], fixes: restored };
  }

  const plugins = host.listPlugins();
  const { patched, failed } = patchAll(host, TEMPLATE_CMD, plugins);
  const settings = [...fixSettings(host.settingsFile, { fix: true }), ...fixUserHooks(host, { fix: true })];
  const { issues, fixes } = verify(host, { fix: true, templateCmd: TEMPLATE_CMD, plugins });
  fixes.push(...restored);

  commit(host, plugins);
  record(host, {
    dur: (Date.now() - started) + 'ms',
    plugins: plugins.length,
    patched: patched.length,
    settings: settings.filter((s) => !s.manual).length,
    fixed: fixes.length,
    issues: issues.length,
    restored: restored.length,
  });

  return { host, scanned: plugins.length, patched, failed, settings, issues, fixes };
}

// Report without touching anything.
export function inspect(hostId) {
  const host = HOSTS[hostId];
  const plugins = host.listPlugins();
  return {
    host,
    plugins,
    incompatible: findIncompatible(host, plugins),
    issues: verify(host, { templateCmd: TEMPLATE_CMD, plugins }).issues,
    settings: [...fixSettings(host.settingsFile), ...fixUserHooks(host)],
    roots: staleRoots(host),
    skills: staleSkills(host, SKILL_SOURCES),
    log: readLog(host),
  };
}

function readLog(host, lines = 5) {
  try {
    return readFileSync(stateFile(host, 'last-run.log'), 'utf8').trim().split('\n').slice(-lines);
  } catch {
    return [];
  }
}
