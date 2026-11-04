// Cross-process resource locks over proper-lockfile (MIT, moxystudio/node-proper-lockfile 4.1.2,
// used as shipped). Each resource key maps to one lock directory under an explicit lock root,
// named by the key's digest. Keys are taken in sorted order so two processes never wait on each
// other in a circle, and a partial acquisition releases what it took. A lock whose directory is
// removed or touched by another process reports compromise through onCompromised, which the
// executor treats as a reason to start no further writes.
import { mkdirSync } from 'node:fs';
import path from 'node:path';
import lockfile from 'proper-lockfile';
import { sha256 } from './canonical.mjs';

export function lockPath(lockRoot, key) {
  return path.join(lockRoot, sha256(key) + '.lock');
}

export async function acquire(keys, { lockRoot, onCompromised = () => {}, stale = 10_000, update = 2_000, retries = { retries: 600, minTimeout: 25, maxTimeout: 250 } }) {
  mkdirSync(lockRoot, { recursive: true });
  const sorted = [...new Set(keys)].sort();
  const releases = [];
  try {
    for (const key of sorted) {
      const target = path.join(lockRoot, sha256(key));
      releases.push(await lockfile.lock(target, { realpath: false, lockfilePath: lockPath(lockRoot, key), stale, update, retries, onCompromised: (err) => onCompromised(Object.assign(err, { resourceKey: key })) }));
    }
  } catch (e) {
    // The acquisition error is the one to report; a lock that also fails to release here is
    // reclaimed by the next acquirer once it is stale (stale ms without an update).
    for (const release of releases.reverse()) await release().catch(() => {});
    throw e;
  }
  let released = false;
  return async () => {
    if (released) return;
    released = true;
    // A lock already lost (removed or taken over) was reported through onCompromised; one that fails
    // to release otherwise is reclaimed by the next acquirer once it is stale, so release never
    // throws into the finally that calls it.
    for (const release of releases.reverse()) await release().catch(() => {});
  };
}
