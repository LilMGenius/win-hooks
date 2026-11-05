import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const app = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (p) => JSON.parse(readFileSync(path.join(app, p), 'utf8'));

// The scheduled CPA task runs a launcher that repair-service.ps1 copies into place and verify.ps1
// checks. It is product code: a profile never carries it (adapters/profile-files.json classes the
// old profile path derived, so agenv save skips it), so a source inside the profile leaves a fresh
// machine with nothing to copy. The source must be a file this package ships.
test('the CPA service launcher source is a file the product package ships, not a profile path', () => {
  const source = read('manifest.json').tasks.cliProxyApi.launcherSource;
  assert.doesNotMatch(source, /^(configs|secrets)\//, 'launcherSource names a profile path: ' + source);
  assert.ok(existsSync(path.join(app, source)), 'launcherSource is missing from the product: ' + source);
  const shipped = read('packaging/allowlist.json').include;
  assert.ok(shipped.some((p) => (p.endsWith('/') ? source.startsWith(p) : source === p)), source + ' is outside packaging/allowlist.json');
  const text = readFileSync(path.join(app, source), 'utf8');
  assert.match(text, /ExpandEnvironmentStrings\("%CLI_PROXY_API_HOME%"\)/);
  assert.match(text, /cli-proxy-api\.exe[\s\S]*config\.yaml[\s\S]*, 0, True\)/);
});
