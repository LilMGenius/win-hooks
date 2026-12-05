// Version directories a live session still runs from (CASE-35, CASE-36).
//
// A host resolves the plugin root variable into a versioned cache path once,
// when a session loads its hooks, and never again. An upgrade run by any other
// process installs the next version beside it and deletes the old one, so
// every hook of every session already open fails from then on: Codex reports
// `hook exited with code 1` and shows nothing else (openai/codex#31383).
//
// Two shapes of the same gap. On Windows the deletion usually stops short of
// the directory itself, because a process the old session started still holds
// it, and that leftover empty directory is the one place those sessions look
// (CASE-35). When nothing held it the directory is gone whole, and its name
// survives only where win-hooks wrote it down: every heal records the root it
// runs from, so the heal and patch that run next from the new version know
// which root to put back (CASE-36).
//
// The repair copies the newest installed version into the old root, real
// files and directories at every depth, so the old sessions run the new code
// until they end. Codex refuses any reparse point at or inside a plugin root:
// a junction root fails the hook with "plugin root is not a directory" and a
// junction inside one with "unsupported plugin entry type" (CASE-39). The copy
// carries the manifest, since Codex loads the highest version and a root
// ranked above the install must be a working plugin, and a .win-hooks-restored
// file marks it as ours and names the version it copies: win-hooks never reads
// it as an installed version, recopies it once another version is installed,
// and deletes it once its record lapses. Nothing real is touched: a directory
// holding any real file or directory and no mark is either a whole older
// version or an install in progress.

import { cpSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { basename, dirname, join, relative, resolve } from 'node:path';
import { toPosix } from './env.mjs';

// A record outlives the last heal from its root by 7 days. Every prompt of a
// session running from a root re-records it, so a record only lapses once its
// session has gone a week without a prompt from the real root (idle, or
// already running restored, since a heal from a restored copy records nothing)
// - longer than a session left open over a long weekend, the longest idle gap
// seen for an open session (CASE-35's ran overnight).
export const RECORD_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const RECORDS = 'roots.json';

// The file that marks a restored copy and names the installed version it copies.
const COPY_MARK = '.win-hooks-restored';

// Plugins win-hooks shipped as under an earlier name, keyed <marketplace>/<plugin>:
// the plugin that carries it now and the folder of that plugin its files moved to.
// A root of the earlier name is restored from there once the host has removed
// the earlier plugin (CASE-38).
const MARKETPLACE = 'show-me-the-env';
const PLUGIN = 'agenv';
const WIN_HOOKS_DIR = 'plugins/win-hooks';
const RENAMED = {
  [MARKETPLACE + '/' + MARKETPLACE]: { plugin: PLUGIN, dir: WIN_HOOKS_DIR },
};

const lstatOf = (path) => {
  try {
    return lstatSync(path);
  } catch {
    return null;
  }
};

const childNames = (dir) => {
  try {
    return readdirSync(dir);
  } catch {
    return [];
  }
};

const isRealDir = (path) => {
  const st = lstatOf(path);
  return Boolean(st && st.isDirectory() && !st.isSymbolicLink());
};

const copiedVersion = (root) => {
  try {
    return readFileSync(join(root, COPY_MARK), 'utf8').trim();
  } catch {
    return null;
  }
};

// An installed version: a real directory whose manifest directory is real, and
// which is not a copy we restored.
const isInstalled = (root, manifest) => isRealDir(root) && isRealDir(join(root, manifest))
  && existsSync(join(root, manifest, 'plugin.json')) && copiedVersion(root) === null;

// Empty, or holding nothing but links: what an upgrade, or an earlier release
// of this repair, left of a version.
const isEmptied = (root, manifest) => isRealDir(root) && !isInstalled(root, manifest)
  && childNames(root).every((name) => lstatOf(join(root, name))?.isSymbolicLink());

// The version a host installed last. Both hosts copy files with their source
// times, so the directory's own creation time is the install time.
function newestInstalled(base, manifest) {
  return childNames(base).filter((name) => !name.startsWith('.')).map((name) => join(base, name))
    .filter((root) => isInstalled(root, manifest))
    .map((root) => ({ root, born: lstatOf(root)?.birthtimeMs ?? 0 }))
    .sort((a, b) => b.born - a.born || compareVersions(basename(b.root), basename(a.root)))[0]?.root;
}

// Resolve the real agenv install for this host, never a copy that happens to
// be running an older session's hook (or an install from the other host).
export function installedWinHooks(host) {
  const root = newestInstalled(join(host.cacheDir, MARKETPLACE, PLUGIN), host.manifestDir);
  return root && join(root, WIN_HOOKS_DIR);
}

// What a root of this place runs once restored: the newest installed version
// of the same plugin, or of the plugin it was renamed to. `same` says which,
// since only a version of the same plugin ranks against it.
function installedFor(host, place) {
  const current = newestInstalled(place.base, host.manifestDir);
  if (current) return { dir: current, version: basename(current), same: true };
  const renamed = RENAMED[place.marketplace + '/' + place.plugin];
  const now = renamed && newestInstalled(join(host.cacheDir, place.marketplace, renamed.plugin), host.manifestDir);
  if (!now || !isRealDir(join(now, renamed.dir))) return null;
  return { dir: join(now, renamed.dir), version: renamed.plugin + '/' + basename(now), same: false };
}

// -- Which version a host loads ----------------------------------------

// Codex loads the highest version directory of a plugin, comparing names as
// semver when both parse and as plain strings otherwise, and one named `local`
// above all (active_plugin_version in openai/codex
// codex-rs/core-plugin-common/src/installed.rs). A root restored above the
// installed version is therefore the one it loads. That happens when a
// catalogue moves a plugin back - openai-curated-remote served visualize 1.0.89
// after 1.0.109 - so a links-only root there that no record names is taken
// away, and a recorded one is restored as a whole copy (CASE-36).
const SEMVER = /^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+([0-9A-Za-z.-]+))?$/;

const compareText = (a, b) => (a < b ? -1 : a > b ? 1 : 0);

// Dot-separated identifiers, as semver orders a pre-release: numbers by value,
// numbers below words, and a shorter list below a longer one it begins.
function compareIdentifiers(a, b) {
  const left = a.split('.');
  const right = b.split('.');
  for (let i = 0; i < Math.min(left.length, right.length); i++) {
    const [x, y] = [left[i], right[i]];
    const numeric = [/^\d+$/.test(x), /^\d+$/.test(y)];
    let order;
    if (numeric[0] && numeric[1]) order = Math.sign(Number(x) - Number(y));
    else if (numeric[0] !== numeric[1]) order = numeric[0] ? -1 : 1;
    else order = compareText(x, y);
    if (order) return order;
  }
  return Math.sign(left.length - right.length);
}

export function compareVersions(a, b) {
  const x = a.match(SEMVER);
  const y = b.match(SEMVER);
  if (!x || !y) return compareText(a, b);
  for (const i of [1, 2, 3]) {
    const order = Math.sign(Number(x[i]) - Number(y[i]));
    if (order) return order;
  }
  // A release ranks above its pre-releases; build metadata breaks the last tie.
  if (x[4] !== y[4]) return !x[4] ? 1 : !y[4] ? -1 : compareIdentifiers(x[4], y[4]);
  if (x[5] !== y[5]) return !x[5] ? -1 : !y[5] ? 1 : compareIdentifiers(x[5], y[5]);
  return 0;
}

// Would a directory named `version` be loaded instead of the installed one?
const outranks = (host, version, installed) => host.loadsHighestVersion
  && (version === 'local' || (installed !== 'local' && compareVersions(version, installed) > 0));

// Where a root sits in a host's cache: <marketplace>/<plugin>/<version>, or a
// folder inside one, whose version root is then `root`.
function placeOf(host, root) {
  if (!host.cacheDir) return null;
  const parts = toPosix(relative(host.cacheDir, root)).split('/');
  if (parts.length < 3 || parts.some((p) => !p || p === '..')) return null;
  const [marketplace, plugin, version] = parts;
  const base = join(resolve(host.cacheDir), marketplace, plugin);
  return { marketplace, plugin, version, base, root: join(base, version) };
}

// -- Records -----------------------------------------------------------

const recordsFile = (host) => join(host.stateDir, RECORDS);

// Unexpired records: root path -> ISO time of the last heal from it.
function readRecords(host, now) {
  let data;
  try {
    data = JSON.parse(readFileSync(recordsFile(host), 'utf8'));
  } catch {
    return {};
  }
  return Object.fromEntries(Object.entries(data || {}).filter(([, at]) => {
    const age = now - Date.parse(at);
    return age >= 0 && age < RECORD_TTL_MS;
  }));
}

// Note the root a heal of this host runs from, when it is a version in that
// host's cache - a checkout run by hand is nobody's session root. Written
// through a rename, so a concurrent heal never reads half a file; two heals
// racing can drop one entry, which that session's next prompt writes back.
//
// Every version of every plugin installed in the cache is noted as well, so a
// plugin other than win-hooks that an upgrade removes whole is also restored
// by the heal that runs next (CASE-36). The expiry sheds the names of versions
// nobody runs any more.
export function recordRoot(host, root, now = Date.now()) {
  const roots = [...installedRoots(host)];
  // A copy we restored is never recorded, so it lapses with the sessions it
  // was restored for even while the host keeps loading it.
  const place = root && placeOf(host, root);
  if (place && copiedVersion(place.root) === null) roots.push(place.root);
  writeRecords(host, roots, now);
}

// Note each root as run from now. Written through a rename, so a concurrent
// heal never reads half a file.
function writeRecords(host, roots, now) {
  if (!roots.length) return;
  try {
    const records = readRecords(host, now);
    for (const r of roots) records[toPosix(resolve(r))] = new Date(now).toISOString();
    mkdirSync(host.stateDir, { recursive: true });
    const tmp = recordsFile(host) + '.' + process.pid;
    writeFileSync(tmp, JSON.stringify(records, null, 2) + '\n');
    renameSync(tmp, recordsFile(host));
  } catch { /* a missing record costs a restart, never a session */ }
}

// Every version directory in the host's cache that is installed right now.
function installedRoots(host) {
  const manifest = host.manifestDir;
  if (!host.cacheDir || !manifest) return [];
  const roots = [];
  for (const marketplace of childNames(host.cacheDir)) {
    for (const plugin of childNames(join(host.cacheDir, marketplace))) {
      const base = join(host.cacheDir, marketplace, plugin);
      for (const name of childNames(base).filter((n) => !n.startsWith('.'))) {
        if (isInstalled(join(base, name), manifest)) roots.push(join(base, name));
      }
    }
  }
  return roots;
}

// -- Finding and restoring ---------------------------------------------

// Every root a live session may still run from that does not hold a working
// copy, plus the ones already restored. `state` is `missing` (removed whole,
// known from a record, or a junction the host refuses as a root), `emptied`
// (left on disk empty or holding only links, which the host refuses),
// `restored`, `outdated` (a copy of a version no longer installed), `lapsed` (a
// copy whose record expired) or `shadowing` (empty or links only, ranked above
// the installed version, and named by no record, so the host loads it in place
// of the install). Reads only: `status` reports from this.
export function staleRoots(host, now = Date.now()) {
  const manifest = host.manifestDir;
  if (!host.cacheDir || !manifest) return [];
  const records = readRecords(host, now);
  const recorded = new Set(Object.keys(records).map((r) => toPosix(resolve(r)).toLowerCase()));
  const found = new Map();
  const add = (root, current, state) => {
    const place = placeOf(host, root);
    const key = toPosix(resolve(root)).toLowerCase();
    if (!place || found.has(key)) return;
    found.set(key, { ...place, root, current: current.dir, currentVersion: current.version, state });
  };

  for (const marketplace of childNames(host.cacheDir)) {
    for (const plugin of childNames(join(host.cacheDir, marketplace))) {
      const base = join(host.cacheDir, marketplace, plugin);
      for (const name of childNames(base).filter((n) => !n.startsWith('.'))) {
        const root = join(base, name);
        const current = installedFor(host, placeOf(host, root));
        if (!current) continue;
        const isRecorded = recorded.has(toPosix(resolve(root)).toLowerCase());
        const copied = copiedVersion(root);
        if (copied !== null && isRealDir(root)) {
          add(root, current, !isRecorded ? 'lapsed' : copied === current.version ? 'restored' : 'outdated');
          continue;
        }
        if (lstatOf(root)?.isSymbolicLink()) {
          if (isRecorded) add(root, current, 'missing');
          continue;
        }
        if (!isEmptied(root, manifest)) continue;
        const shadows = current.same && outranks(host, name, current.version) && !isRecorded;
        add(root, current, shadows ? 'shadowing' : 'emptied');
      }
    }
  }

  // Only a version of a plugin still installed, or renamed to one, is
  // restored: an uninstall leaves nothing newer to run.
  for (const root of Object.keys(records)) {
    const place = placeOf(host, root);
    if (!place || lstatOf(root)) continue;
    const current = installedFor(host, place);
    if (current) add(resolve(root), current, 'missing');
  }
  return [...found.values()];
}

// Take away a root whatever is in it, without following a link out of it.
function clear(root) {
  const st = lstatOf(root);
  if (!st) return;
  if (st.isSymbolicLink()) unlinkSync(root);
  else rmSync(root, { recursive: true, force: true });
}

// A whole copy of the installed version with every link it holds followed, so
// no reparse point is left at any depth. A missing root is built beside its
// name and renamed into place, so a host never reads half of one; a directory
// still on disk may be held open by a process, so it is emptied and filled in
// place. The mark is written last.
function copyInto({ root, current, currentVersion }, manifest) {
  const st = lstatOf(root);
  if (st && !st.isSymbolicLink()) {
    // An install may have finished since the scan. Don't clear its files.
    const copied = copiedVersion(root);
    if (copied === currentVersion || (copied === null && !isEmptied(root, manifest))) return false;
    for (const name of childNames(root)) clear(join(root, name));
    cpSync(current, root, { recursive: true, dereference: true });
    writeFileSync(join(root, COPY_MARK), currentVersion + '\n');
  } else {
    mkdirSync(dirname(root), { recursive: true });
    const tmp = mkdtempSync(join(dirname(root), '.win-hooks-'));
    try {
      const staged = join(tmp, 'copy');
      cpSync(current, staged, { recursive: true, dereference: true });
      writeFileSync(join(staged, COPY_MARK), currentVersion + '\n');
      if (st?.isSymbolicLink() && lstatOf(root)?.isSymbolicLink()) unlinkSync(root);
      if (lstatOf(root)) return false;
      renameSync(staged, root);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  }
  return true;
}

// Restore every root staleRoots finds broken, and take away every one that
// shadows the installed version or outlived its record; returns one line per root.
export function restoreStaleRoots(host, now = Date.now()) {
  const lines = [];
  for (const s of staleRoots(host, now)) {
    if (s.state === 'restored') continue;
    if (s.state === 'shadowing' || s.state === 'lapsed') {
      try {
        clear(s.root);
      } catch (e) {
        lines.push('could not remove ' + s.plugin + '/' + s.version + ' - ' + e.message);
        continue;
      }
      lines.push('removed ' + s.plugin + '/' + s.version + (s.state === 'lapsed'
        ? ', a restored copy no session has run from for a week ('
        : ', which ranked above the installed ' + s.currentVersion + ' so the host loaded it instead (') + s.marketplace + ')');
      continue;
    }
    try {
      if (!copyInto(s, host.manifestDir)) continue;
    } catch (e) {
      lines.push('could not restore ' + s.plugin + '/' + s.version + ' - ' + e.message);
      continue;
    }
    // The restore starts the record's week, so a root found emptied and named
    // by no record is not taken away as lapsed by the next heal.
    writeRecords(host, [s.root], now);
    lines.push((s.state === 'missing' ? 'restored removed root ' : 'recopied ') + s.plugin + '/' + s.version
      + ' as a copy of ' + s.currentVersion + ' for the sessions still running from it (' + s.marketplace + ')');
  }
  return lines;
}
