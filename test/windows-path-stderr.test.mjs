import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const module = pathToFileURL(path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'src', 'platform', 'windows-path.mjs')).href;

// Windows PowerShell started with -EncodedCommand writes its progress records to stderr as CLIXML
// (measured 2026-11-03 on the clean Windows guest: 2.4 KB from the launch probe). Reaching agenv's
// own stderr, that text made a Windows PowerShell caller that redirects stderr stop reading it,
// and agenv blocked forever writing to the full pipe. A probe's stderr stays with the probe.
test('a PowerShell probe never writes to agenv\'s own stderr', { skip: process.platform !== 'win32' && 'Windows PowerShell exists only on Windows' }, () => {
  const script = "Write-Progress -Activity probe -Status running; '{\"ok\":true}'";
  const encoded = Buffer.from(script, 'utf16le').toString('base64');
  const child = 'const m = await import(' + JSON.stringify(module) + '); process.stdout.write(JSON.stringify(m.runEncoded(' + JSON.stringify(encoded) + ')))';
  const r = spawnSync(process.execPath, ['--input-type=module', '-e', child], { encoding: 'utf8', timeout: 60_000 });
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(JSON.parse(r.stdout), { ok: true });
  assert.equal(r.stderr.includes('CLIXML'), false, 'the probe\'s progress reached the caller: ' + r.stderr.slice(0, 200));
});
