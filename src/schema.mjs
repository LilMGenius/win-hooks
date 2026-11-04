// Trusted validators for agenv's versioned inputs and outputs. Schemas are read from this
// package's schemas/ directory and compiled once by Ajv (MIT, ajv-validator/ajv), used as
// shipped: strict mode, no type coercion, no defaults, no removal of unknown properties, and no
// loadSchema, so a $ref can only resolve to a schema already registered here and never to the
// network. A $ref outside "#" or "urn:agenv:" is refused before Ajv sees the schema.
import { readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import Ajv2020 from 'ajv/dist/2020.js';

const SCHEMA_DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'schemas');
export const KINDS = ['action', 'result', 'profile', 'private-save', 'plan'];
// The data root's manifest.json is not a versioned document: its top level stays open for keys a
// bootstrap owns, so it is validated by name, outside the closed-document kinds above.
const OPEN_KINDS = ['profile-manifest'];

export const EXIT = Object.freeze({ ok: 0, invalidInput: 2, userAction: 3, conflict: 4, failure: 5, cancelled: 130 });

// One exit per result status. Satisfied and changed both mean the requested postcondition holds;
// unsupported means it cannot be reached, which is a failure rather than a user action.
export const STATUS_EXIT = Object.freeze({
  satisfied: EXIT.ok,
  changed: EXIT.ok,
  'needs-auth': EXIT.userAction,
  'needs-consent': EXIT.userAction,
  conflict: EXIT.conflict,
  unsupported: EXIT.failure,
  failed: EXIT.failure,
  cancelled: EXIT.cancelled,
});

// When results disagree the process reports the most severe one: cancellation, then failure,
// then conflict, then a required user action.
const SEVERITY = [EXIT.ok, EXIT.userAction, EXIT.conflict, EXIT.failure, EXIT.cancelled];

export class SchemaError extends Error {
  constructor(kind, errors) {
    super(kind + ' failed validation: ' + errors.map((e) => (e.path || '/') + ' ' + e.message).join('; '));
    this.kind = kind;
    this.errors = errors;
    this.exitCode = EXIT.invalidInput;
  }
}

export function assertLocalRefs(schema, where = '') {
  if (Array.isArray(schema)) return schema.forEach((s, i) => assertLocalRefs(s, where + '/' + i));
  if (!schema || typeof schema !== 'object') return;
  for (const [key, value] of Object.entries(schema)) {
    if ((key === '$ref' || key === '$dynamicRef') && !(typeof value === 'string' && (value.startsWith('#') || value.startsWith('urn:agenv:')))) {
      throw new Error('schema reference outside this package at ' + where + '/' + key + ': ' + value);
    }
    assertLocalRefs(value, where + '/' + key);
  }
}

function loadValidators() {
  const ajv = new Ajv2020({ strict: true, allErrors: true, coerceTypes: false, useDefaults: false, removeAdditional: false, allowUnionTypes: true });
  for (const file of readdirSync(SCHEMA_DIR).filter((f) => f.endsWith('.schema.json')).sort()) {
    const schema = JSON.parse(readFileSync(path.join(SCHEMA_DIR, file), 'utf8'));
    assertLocalRefs(schema, file);
    ajv.addSchema(schema);
  }
  return Object.fromEntries([...KINDS, ...OPEN_KINDS].map((kind) => [kind, ajv.getSchema('urn:agenv:' + kind)]));
}

const validators = loadValidators();

export const STATUSES = Object.freeze([...JSON.parse(readFileSync(path.join(SCHEMA_DIR, 'result.schema.json'), 'utf8')).properties.status.enum]);

export function validate(kind, data) {
  const check = validators[kind];
  if (!check) throw new Error('unknown schema kind: ' + kind);
  if (check(data)) return { ok: true, errors: [] };
  return { ok: false, errors: check.errors.map((e) => ({ path: e.instancePath, keyword: e.keyword, message: e.message })) };
}

export function parse(kind, data) {
  const { ok, errors } = validate(kind, data);
  if (!ok) throw new SchemaError(kind, errors);
  return data;
}

export function exitCodeFor(results) {
  if (results.length === 0) return EXIT.invalidInput;
  let worst = EXIT.ok;
  for (const r of results) {
    const code = STATUS_EXIT[parse('result', r).status];
    if (SEVERITY.indexOf(code) > SEVERITY.indexOf(worst)) worst = code;
  }
  return worst;
}
