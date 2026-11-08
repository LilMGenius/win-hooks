import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

test('PowerShell restore protects the user environment', { skip: process.platform !== 'win32' }, () => {
  const script = fileURLToPath(new URL('../scripts/user-env.test.ps1', import.meta.url));
  const result = spawnSync('pwsh', ['-NoProfile', '-File', script], { encoding: 'utf8' });
  assert.equal(result.status, 0, result.stdout + result.stderr);
});
