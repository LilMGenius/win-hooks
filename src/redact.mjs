// Everything agenv writes about a run passes through here first: credential-named keys lose their
// values, strings shaped like a private key, a token or a planted canary are replaced by a label,
// and the home directory becomes {HOME}. A journal can then be read, shared or attached to an
// issue without carrying a secret or the machine's identity.
import { portable } from './canonical.mjs';

const SECRET_KEYS = /^(tokens?|password|passwd|secrets?|api[-_]?key|access[-_]?token|refresh[-_]?token|credentials?|private[-_]?key|authorization|cookie)$/i;
const SECRET_SHAPES = [
  ['private-key', /-----BEGIN (?:[A-Z]+ )?PRIVATE KEY(?: BLOCK)?-----[\s\S]*?(?:-----END[^-]*-----|$)/g],
  ['github-token', /\bgh[pousr]_[A-Za-z0-9]{36,}\b/g],
  ['npm-token', /\bnpm_[A-Za-z0-9]{36}\b/g],
  ['api-key', /\bsk-(?:ant-|proj-)?[A-Za-z0-9_-]{20,}\b/g],
  ['bearer', /\bBearer\s+[A-Za-z0-9._~+/-]{16,}=*/g],
  ['canary', /\bAGENV_CANARY_[A-Z0-9]{8,}\b/g],
];

export function redactString(s) {
  return SECRET_SHAPES.reduce((out, [label, shape]) => out.replace(shape, '[redacted:' + label + ']'), s);
}

export function redact(value, home) {
  const walk = (v) => {
    if (typeof v === 'string') return redactString(v);
    if (Array.isArray(v)) return v.map(walk);
    if (v && typeof v === 'object') return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, SECRET_KEYS.test(k) ? '[redacted:key]' : walk(x)]));
    return v;
  };
  return walk(portable(value, home));
}
