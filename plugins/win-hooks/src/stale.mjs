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
// The repair links each directory of the newest installed version into the
// old root with a junction, so the old sessions run the new code until they
// end. Nothing real is touched: a directory holding any real file or
// directory is either a whole older version or an install in progress, and
// the restored root gets no manifest directory, so it never reads as an
// installed version. Removing a junction does not follow it.

import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, readlinkSync, renameSync, rmdirSync, statSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { toPosix } from './env.mjs';

// A record outlives the last heal from its root by 7 days. Every prompt of a
// session running from a root re-records it, so a record only lapses once its
// session has gone a week without a prompt from the real root (idle, or
// already running restored, since node resolves the junctions to the installed
// root) - longer than a session left open over a long weekend, the longest
// idle gap seen for an open session (CASE-35's ran overnight).
export const RECORD_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const RECORDS = 'roots.json';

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

// An installed version: its manifest directory is real, not one of our links.
const isInstalled = (root, manifest) => isRealDir(join(root, manifest)) && existsSync(join(root, manifest, 'plugin.json'));

// Empty, or holding nothing but links: what an upgrade left of a version.
const isEmptied = (root, manifest) => isRealDir(root) && !isInstalled(root, manifest)
  && childNames(root).every((name) => lstatOf(join(root, name))?.isSymbolicLink());

const samePath = (a, b) => {
  const norm = (p) => resolve(String(p).replace(/^\\\\\?\\/, '')).replace(/[\\/]+$/, '').toLowerCase();
  return norm(a) === norm(b);
};

const linkedTo = (link, target) => {
  try {
    return lstatOf(link)?.isSymbolicLink() && samePath(readlinkSync(link), target);
  } catch {
    return false;
  }
};

// Point `link` at `target`; returns whether anything changed.
function linkTo(link, target) {
  const st = lstatOf(link);
  if (st && !st.isSymbolicLink()) return false;
  if (st) {
    if (samePath(readlinkSync(link), target)) return false;
    unlinkSync(link);
  }
  symlinkSync(target, link, 'junction');
  return true;
}

// The version a host installed last. Both hosts copy files with their source
// times, so the directory's own creation time is the install time.
function newestInstalled(base, manifest) {
  return childNames(base).filter((name) => !name.startsWith('.')).map((name) => join(base, name))
    .filter((root) => isInstalled(root, manifest))
    .map((root) => ({ root, born: statSync(root).birthtimeMs }))
    .sort((a, b) => b.born - a.born)[0]?.root;
}

const linkable = (current, manifest) =>
  childNames(current).filter((name) => name !== manifest && isRealDir(join(current, name)));

// -- Which version a host loads ----------------------------------------

// Codex loads the highest version directory of a plugin, comparing names as
// semver when both parse and as plain strings otherwise, and one named `local`
// above all (active_plugin_version in openai/codex
// codex-rs/core-plugin-common/src/installed.rs). A root restored above the
// installed version is therefore the one it loads, finds no manifest in, and
// drops the plugin over. That happens when a catalogue moves a plugin back -
// openai-curated-remote served visualize 1.0.89 after 1.0.109 - so such a root
// is never restored, and one already restored is taken away (CASE-36).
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

// Where a root sits in a host's cache: <marketplace>/<plugin>/<version>.
function placeOf(host, root) {
  if (!host.cacheDir) return null;
  const parts = toPosix(relative(host.cacheDir, root)).split('/');
  if (parts.length !== 3 || parts.some((p) => !p || p === '..')) return null;
  const [marketplace, plugin, version] = parts;
  return { marketplace, plugin, version, base: dirname(resolve(root)) };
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
  if (placeOf(host, root)) roots.push(root);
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
// known from a record), `emptied` (left on disk with no working links),
// `restored`, or `shadowing` (empty or links only, and ranked above the
// installed version, so the host loads it instead). Reads only: `status`
// reports from this.
export function staleRoots(host, now = Date.now()) {
  const manifest = host.manifestDir;
  if (!host.cacheDir || !manifest) return [];
  const found = new Map();
  const add = (root, current, state) => {
    const place = placeOf(host, root);
    const key = toPosix(resolve(root)).toLowerCase();
    if (!place || found.has(key)) return;
    found.set(key, { ...place, root, current, currentVersion: current.slice(place.base.length + 1), state });
  };

  for (const marketplace of childNames(host.cacheDir)) {
    for (const plugin of childNames(join(host.cacheDir, marketplace))) {
      const base = join(host.cacheDir, marketplace, plugin);
      const current = newestInstalled(base, manifest);
      if (!current) continue;
      for (const name of childNames(base).filter((n) => !n.startsWith('.'))) {
        const root = join(base, name);
        if (!isEmptied(root, manifest)) continue;
        if (outranks(host, name, current.slice(base.length + 1))) {
          add(root, current, 'shadowing');
          continue;
        }
        const whole = linkable(current, manifest).every((n) => linkedTo(join(root, n), join(current, n)));
        add(root, current, whole ? 'restored' : 'emptied');
      }
    }
  }

  // Only a version of a plugin still installed is restored: an uninstall
  // leaves nothing newer to run. A version above the installed one is not
  // restored either, since the host would load it in place of the install.
  for (const root of Object.keys(readRecords(host, now))) {
    const place = placeOf(host, root);
    if (!place || lstatOf(root)) continue;
    const current = newestInstalled(place.base, manifest);
    if (current && !outranks(host, place.version, current.slice(place.base.length + 1))) {
      add(resolve(root), current, 'missing');
    }
  }
  return [...found.values()];
}

// Restore every root staleRoots finds broken, and take away every one that
// shadows the installed version; returns one line per root.
export function restoreStaleRoots(host, now = Date.now()) {
  const lines = [];
  for (const s of staleRoots(host, now)) {
    if (s.state === 'restored') continue;
    if (s.state === 'shadowing') {
      try {
        for (const name of childNames(s.root)) unlinkSync(join(s.root, name));
        rmdirSync(s.root);
      } catch (e) {
        lines.push('could not remove ' + s.plugin + '/' + s.version + ' - ' + e.message);
        continue;
      }
      lines.push('removed ' + s.plugin + '/' + s.version + ', which ranked above the installed '
        + s.currentVersion + ' so the host loaded it instead (' + s.marketplace + ')');
      continue;
    }
    try {
      mkdirSync(s.root, { recursive: true });
      for (const name of linkable(s.current, host.manifestDir)) linkTo(join(s.root, name), join(s.current, name));
    } catch (e) {
      lines.push('could not restore ' + s.plugin + '/' + s.version + ' - ' + e.message);
      continue;
    }
    lines.push((s.state === 'missing' ? 'restored removed root ' : 'relinked ') + s.plugin + '/' + s.version
      + ' to ' + s.currentVersion + ' for the sessions still running from it (' + s.marketplace + ')');
  }
  return lines;
}
