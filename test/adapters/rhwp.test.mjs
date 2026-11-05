import test from 'node:test';
import assert from 'node:assert/strict';
import { archiveSteps, adapters } from '../../adapters/rhwp/adapter.mjs';
import { planOperation } from '../../src/lifecycle.mjs';

test('release plans use the pinned archive and reject unsupported binaries', () => {
  for (const [platform, arch, name] of [['win32', 'x64', 'windows-x86_64.zip'], ['linux', 'x64', 'linux-x86_64.tar.gz'], ['linux', 'arm64', 'linux-aarch64.tar.gz']]) {
    const steps = archiveSteps({ platform, arch, home: '/tmp/home', env: {} }, { version: '0.8.7' });
    assert.ok(steps[0].fetch.url.endsWith(name));
    assert.match(steps[0].fetch.sha256, /^[a-f0-9]{64}$/);
    assert.equal(steps[3].pathAdd.endsWith('rhwp'), true);
  }
  assert.throws(() => archiveSteps({ platform: 'win32', arch: 'arm64', home: '/tmp/home', env: {} }, { version: '0.8.7' }), /No verified/);
  assert.throws(() => archiveSteps({ platform: 'linux', arch: 'x64', home: '/tmp/home', env: {} }, { version: '1.0.0' }), /No verified/);
  assert.equal(planOperation(adapters[0], 'install', { platform: 'darwin', arch: 'x64', home: '/tmp/home' }, { version: '0.8.7' }).status, 'unsupported');
});
