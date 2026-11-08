import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { underTemp } from '../src/platform/own-user.mjs';

test('all Windows temp rules agree on the same paths', { skip: process.platform !== 'win32' }, () => {
  const script = fileURLToPath(new URL('./temp-rules.ps1', import.meta.url));
  const dir = mkdtempSync(path.join(os.tmpdir(), 'agenv-long-temp-path-'));
  try {
    const result = spawnSync('pwsh', ['-NoProfile', '-File', script, '-ShortTarget', dir], { encoding: 'utf8' });
    assert.equal(result.status, 0, result.stdout + result.stderr);
    const rows = JSON.parse(result.stdout);
    assert.equal(rows.length, 4);
    for (const [index, row] of rows.entries()) {
      const expected = index < 3;
      assert.deepEqual([underTemp(row.path), row.common, row.installer, row.verify], [expected, expected, expected, expected], row.path);
    }
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
