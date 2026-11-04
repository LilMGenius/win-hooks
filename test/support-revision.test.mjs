import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadSupport } from '../src/inventory.mjs';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');

// F1: every support cell says why it has its status and when that was recorded: a reason and the
// revision (a commit of this repository) that recorded it.
test('every support cell carries a reason and a revision this repository holds', () => {
  const cells = loadSupport().cells;
  assert.ok(cells.length > 0);
  const missing = cells.filter((c) => !c.reason || !/^[0-9a-f]{12}$/.test(c.revision ?? '')).map((c) => [c.adapter, c.os, c.operation].join(' '));
  assert.deepEqual(missing, [], 'cells without a reason or revision');
  const known = new Set(execFileSync('git', ['-C', ROOT, 'log', '--all', '--format=%h', '--abbrev=12'], { encoding: 'utf8' }).split(/\s+/).filter(Boolean));
  const shallow = execFileSync('git', ['-C', ROOT, 'rev-parse', '--is-shallow-repository'], { encoding: 'utf8' }).trim() === 'true';
  if (shallow) return;
  const unknown = [...new Set(cells.map((c) => c.revision))].filter((r) => !known.has(r));
  assert.deepEqual(unknown, [], 'revisions that are no commit of this repository');
});
