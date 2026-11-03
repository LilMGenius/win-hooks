// How a detection probe reports what it could not observe. Only a missing file reads as absent; any
// other read error (a directory in its place, no permission) propagates with its cause. An OS query
// that timed out or failed to start is a detection failure, which inventory records with its cause,
// so load never plans an install over a copy that is there and follow never skips its edit check.
import { LifecycleError } from '../src/lifecycle.mjs';

export function readIfPresent(read, absent = null) {
  try { return read(); } catch (e) { if (e.code === 'ENOENT') return absent; throw e; }
}

export function probeFailed(what, r) {
  const why = r?.timedOut ? 'timed out' : r?.error ?? 'exited ' + r?.exit;
  return new LifecycleError('probe-failed', what + ' did not answer (' + why + '), so whether it is installed is unknown');
}
