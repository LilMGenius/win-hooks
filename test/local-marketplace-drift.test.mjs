import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { compareVersions, localMarketplaces, marketplaceDrift } from '../scripts/local-marketplace-drift.mjs';

// A local marketplace is a checkout nobody updates. One recloned from a stale fork served an old plugin while its source had
// released the fix, so a checkout behind its source's latest release fails, and a fork with no upstream remote is named.
test('a local checkout behind its source release or a fork without an upstream remote fails; a current one passes', (t) => {
  const base = mkdtempSync(path.join(os.tmpdir(), 'agenv-marketplace-'));
  t.after(() => rmSync(base, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }));
  const plugin = (name, version) => {
    const dir = path.join(base, name);
    mkdirSync(path.join(dir, 'plugins', name, '.codex-plugin'), { recursive: true });
    writeFileSync(path.join(dir, 'plugins', name, '.codex-plugin', 'plugin.json'), JSON.stringify({ name, version }));
    return dir;
  };
  const remotes = {
    [plugin('stale', '0.2.45')]: { upstream: 'https://github.com/maker/stale.git', origin: 'https://github.com/person/stale.git' },
    [plugin('fresh', '1.4.0')]: { upstream: '', origin: 'https://github.com/maker/fresh.git' },
    [plugin('orphan-fork', '2.0.0')]: { upstream: '', origin: 'https://github.com/person/orphan-fork.git' },
  };
  const marketplaces = [
    { name: 'stale', dir: path.join(base, 'stale') },
    { name: 'fresh', dir: path.join(base, 'fresh') },
    { name: 'orphan-fork', dir: path.join(base, 'orphan-fork') },
    { name: 'bundled', dir: path.join(base, 'not-a-checkout') },
  ];
  mkdirSync(path.join(base, 'not-a-checkout'));
  const findings = marketplaceDrift(marketplaces, {
    remotesOf: (dir) => remotes[dir] ?? null,
    forkParent: (repo) => (repo === 'person/orphan-fork' ? 'maker/orphan-fork' : null),
    latestRelease: (repo) => ({ 'maker/stale': 'v0.2.46', 'maker/fresh': 'v1.4.0' })[repo] ?? null,
  });
  assert.deepEqual(Object.fromEntries(findings.map((f) => [f.name, f.state])), { stale: 'behind', fresh: 'current', 'orphan-fork': 'no-upstream', bundled: 'skipped' });
});

test('local marketplaces are read from both hosts, and versions compare numerically', () => {
  const codex = '[marketplaces.one]\nsource_type = "local"\nsource = \'\\\\?\\C:\\work\\one\'\n\n[marketplaces.two]\nsource_type = "git"\nsource = "https://github.com/a/two.git"\n';
  const claude = { three: { source: { source: 'directory', path: '/work/three' } }, four: { source: { source: 'github', repo: 'b/four' } } };
  assert.deepEqual(localMarketplaces(codex, claude), [{ name: 'one', dir: 'C:\\work\\one' }, { name: 'three', dir: '/work/three' }]);
  assert.ok(compareVersions('0.2.10', 'v0.2.9') > 0);
  assert.equal(compareVersions('1.4.0', 'v1.4.0'), 0);
});
