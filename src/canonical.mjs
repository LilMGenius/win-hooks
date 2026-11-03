// One byte form for every value agenv hashes: object keys sorted recursively, arrays kept in
// their meaningful order, no whitespace, and nothing JSON cannot carry exactly. Equal values
// give equal bytes on every machine, so a digest or an action id names content, not a run.
import { createHash } from 'node:crypto';

export function canonical(value) {
  const walk = (v, where) => {
    if (v === null || typeof v === 'string' || typeof v === 'boolean') return JSON.stringify(v);
    if (typeof v === 'number') {
      if (!Number.isFinite(v)) throw new Error('not a finite number at ' + where);
      return JSON.stringify(v);
    }
    if (Array.isArray(v)) return '[' + v.map((x, i) => walk(x, where + '/' + i)).join(',') + ']';
    if (typeof v === 'object' && Object.getPrototypeOf(v) === Object.prototype) {
      return '{' + Object.keys(v).sort().map((k) => {
        if (v[k] === undefined) throw new Error('undefined value at ' + where + '/' + k);
        return JSON.stringify(k) + ':' + walk(v[k], where + '/' + k);
      }).join(',') + '}';
    }
    throw new Error('cannot canonicalize ' + typeof v + ' at ' + where);
  };
  return walk(value, '');
}

export const sha256 = (bytes) => createHash('sha256').update(bytes).digest('hex');
export const digest = (value) => sha256(canonical(value));

export function actionId({ adapterId, operation, inputs, expectedStateDigest }) {
  return digest({ adapterId, operation, inputs, expectedStateDigest });
}

// A home directory is machine identity, so it never reaches a plan: every string spelling of
// it becomes the {HOME} token before hashing.
export function portable(value, home) {
  if (!home) return value;
  const spellings = [...new Set([home, home.replaceAll('\\', '/'), home.replaceAll('/', '\\')])].sort((a, b) => b.length - a.length);
  const walk = (v) => {
    if (typeof v === 'string') return spellings.reduce((s, h) => s.split(h).join('{HOME}'), v);
    if (Array.isArray(v)) return v.map(walk);
    if (v && typeof v === 'object') return Object.fromEntries(Object.entries(v).map(([k, x]) => [walk(k), walk(x)]));
    return v;
  };
  return walk(value);
}
