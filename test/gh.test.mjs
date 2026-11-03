import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { builtinRegistry } from '../src/inventory.mjs';
import { declarationFor, preflight } from '../src/lifecycle.mjs';

const tmp = (t) => { const d = mkdtempSync(path.join(os.tmpdir(), 'agenv-gh-')); t.after(() => rmSync(d, { recursive: true, force: true })); return d; };

// The digests are GitHub CLI's own gh_2.101.0_checksums.txt, read 2026-11-03.
test('gh installs the exact release from its GitHub archive, checked against the release checksums', async (t) => {
  const gh = (await builtinRegistry()).get('gh');
  assert.equal(gh.lifecycle, true, 'gh has install routes, not only detection');
  const home = tmp(t);
  const steps = (platform, arch) => declarationFor(gh, 'install', platform).plan({ platform, arch, home, installRoot: path.join(home, 'tools'), env: { SystemRoot: 'C:\\Windows' } }, { version: '2.101.0' });
  const win = steps('win32', 'x64');
  assert.deepEqual([win[0].fetch.url, win[0].fetch.sha256], ['https://github.com/cli/cli/releases/download/v2.101.0/gh_2.101.0_windows_amd64.zip', 'bc6c814367b193cd8e713611d61e36013c0ef843b8f516458fe3eda039192794']);
  assert.deepEqual(win.at(-1), { pathAdd: path.join(home, 'tools', 'gh', 'v2.101.0', 'bin') });
  const linux = steps('linux', 'arm64');
  assert.deepEqual([linux[0].fetch.url, linux[0].fetch.sha256], ['https://github.com/cli/cli/releases/download/v2.101.0/gh_2.101.0_linux_arm64.tar.gz', 'b57e8063f18862647c9d22727c32e9da1b963f8bf9db648fe123a6975695640f']);
  assert.ok(linux[2].run.includes('--strip-components=1'), 'the Linux archive holds one top folder');
  assert.equal(steps('darwin', 'arm64')[0].fetch.sha256, 'e4303e39d8f07141c4bad4b99b01079f05029c59b27076e8fbc825c985ecdd8b');
  const pf = await preflight(gh, 'install', { platform: 'linux', arch: 'x64', home, env: { PATH: path.dirname(process.execPath) } }, { version: '0.0.1' }, { installed: false });
  assert.deepEqual([pf.blocked?.status, pf.blocked?.code], ['unsupported', 'no-digest'], 'a release agenv carries no digest for is refused before anything downloads');
});
