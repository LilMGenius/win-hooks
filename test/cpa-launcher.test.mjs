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

// The restart launcher runs the PowerShell after its #PS marker from its own bytes, so a Desktop
// hardlink works without a second file. It may stop only the release folders beside CLI_PROXY_API_HOME and
// must start CPA again through the agenv task, never the binary directly.
test('the CPA restart launcher stops only its own releases and starts it through the agenv task', () => {
  const pairs = read('manifest.json').desktopLaunchers;
  const pair = pairs.find((p) => p.windows.endsWith('cli-proxy-api-restart.cmd'));
  assert.ok(pair, 'manifest.json desktopLaunchers lacks the restart launcher');
  for (const p of pairs.flatMap((x) => [x.windows, x.posix])) assert.ok(existsSync(path.join(app, p)), 'desktop launcher missing: ' + p);
  const text = readFileSync(path.join(app, pair.windows), 'utf8');
  const ps = text.slice(text.lastIndexOf('#PS') + 3);
  assert.match(text, /LastIndexOf\('#' \+ 'PS'\)/, 'the cmd half must locate the #PS marker without containing it literally');
  assert.equal(text.split('#PS').length, 2, 'exactly one #PS marker');
  assert.ok(ps.includes(String.raw`'\agenv-cli-proxy-api'`), 'the restart targets the agenv task');
  assert.match(ps, /schtasks \/End[\s\S]*Stop-Process[\s\S]*schtasks \/Run/);
  assert.match(ps, /Where-Object \{ Test-OwnRelease \$_\.ExecutablePath \} \| ForEach-Object \{ Stop-Process/, 'Stop-Process must be filtered to our release executables');
  assert.match(ps, /-like 'CLIProxyAPI_\*'/, 'an own release is a CLIProxyAPI_* folder beside the home');
  assert.match(ps, /\$now = @\(Get-Holders \| Where-Object \{ \$_\.ExecutablePath -ieq \$exe \}\)/, 'the restarted process must run the current release');
  assert.doesNotMatch(ps, /Start-Process|& \$exe/, 'the proxy starts only through the scheduled task');
});

// The quota launcher only reads: it sends each auth file's token to Anthropic's usage endpoint and
// token count (which generates nothing) and prints limits, reset tickets and an account hold, so it
// must never print a token, write a file, stop or start CPA, or send any other POST.
test('the CPA quota launcher only reads and never prints a token', () => {
  const pair = read('manifest.json').desktopLaunchers.find((p) => p.windows.endsWith('cli-proxy-api-quota.cmd'));
  assert.ok(pair, 'manifest.json desktopLaunchers lacks the quota launcher');
  for (const file of [pair.windows, pair.posix]) {
    const text = readFileSync(path.join(app, file), 'utf8');
    assert.match(text, /api\/oauth\/usage\?cedar_ember=1/, file + ' must read the usage endpoint with reset grants');
    assert.doesNotMatch(text, /(Write-Host|console\.(log|table))\([^)\n]*access_token/, file + ' prints a token');
    const reads = text.replace(/-Method Post -Uri 'https:\/\/api\.anthropic\.com\/v1\/messages\/count_tokens'/, '');
    assert.doesNotMatch(reads, /Stop-Process|schtasks|Set-Content|Out-File|writeFileSync|\bkill\b|-Method\s+Post|method:\s*'POST'/i, file + ' must only read');
  }
});
