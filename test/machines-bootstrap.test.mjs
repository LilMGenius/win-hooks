import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { whichAll } from '../src/adapters.mjs';
import { run } from '../src/runtime.mjs';
import { addKeySnippet, bootstrapScript, passwordsOffSnippet } from '../src/machines/bootstrap-script.mjs';

// The script a new machine runs is generated from arguments. Its text is checked here for what must never be in it, and its two
// file-editing steps run in real PowerShell against temporary files, since a step that mangles sshd_config locks a person out.
const KEY = 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIEXAMPLEEXAMPLEEXAMPLEEXAMPLEEXAMPLEEXAMPLE0000 agenv-runner';
const windowsOnly = { skip: process.platform !== 'win32' && 'the steps edit Windows OpenSSH files in PowerShell' };
const [POWERSHELL] = process.platform === 'win32' ? await whichAll('powershell') : [];

const powershell = async (script) => {
  const r = await run({ executable: POWERSHELL, args: ['-NoProfile', '-NonInteractive', '-Command', '-'], input: script, timeoutMs: 60_000 });
  assert.equal(r.exit, 0, r.stderr.text);
  return r.stdout.text;
};
const scratch = (t) => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'agenv-bootstrap-test-'));
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }));
  return dir;
};

test('the script limits the SSH rule to the local subnet, names it with the agenv- prefix and carries the one public key', () => {
  const text = bootstrapScript({ publicKey: KEY });
  assert.match(text, /New-NetFirewallRule -Name 'agenv-runner-ssh'.*-RemoteAddress LocalSubnet( |$)/m);
  assert.ok(text.includes(KEY));
  assert.match(text, /OpenSSH\.Server/);
  assert.match(text, /standby-timeout-ac 0/);
  assert.ok(!/(?:^|[^\d.])(?:10|172|192)\.\d+\.\d+\.\d+/.test(text), 'no address of anyone is written into the script');
  assert.ok(!/PRIVATE KEY/i.test(text));
  const more = bootstrapScript({ publicKey: KEY, alsoAllow: ['100.64.0.0/10'], ruleName: 'agenv-box-ssh' });
  assert.match(more, /-Name 'agenv-box-ssh'.*-RemoteAddress LocalSubnet,100\.64\.0\.0\/10/);
});

test('a private key, a key line that could break out of its quotes, a rule without the prefix and a loose network are refused', () => {
  // Built from pieces so this file itself is not shaped like a secret.
  const header = '-----BEGIN ' + 'OPENSSH PRIVATE KEY-----';
  assert.throws(() => bootstrapScript({ publicKey: header + '\nAAAA\n' + header.replace('BEGIN', 'END') }), /public key/i);
  assert.throws(() => bootstrapScript({ publicKey: "ssh-ed25519 AAAAC3Nza' ; Remove-Item C:/x ; '" }), /public key/i);
  assert.throws(() => bootstrapScript({ publicKey: KEY + '\nssh-ed25519 AAAAC3NzaSECOND' }), /public key/i);
  assert.throws(() => bootstrapScript({ publicKey: KEY, ruleName: 'open-ssh' }), /agenv-/);
  assert.throws(() => bootstrapScript({ publicKey: KEY, ruleName: "agenv-x'; calc" }), /agenv-/);
  assert.throws(() => bootstrapScript({ publicKey: KEY, alsoAllow: ['0.0.0.0/0'] }), /whole internet|network/i);
  assert.throws(() => bootstrapScript({ publicKey: KEY, alsoAllow: ['Any'] }), /network/i);
});

test('the generated script parses as PowerShell', windowsOnly, async (t) => {
  const dir = scratch(t);
  const file = path.join(dir, 'bootstrap.ps1');
  writeFileSync(file, bootstrapScript({ publicKey: KEY, alsoAllow: ['100.64.0.0/10'] }));
  const out = await powershell("$e = $null; $t = $null; [void][System.Management.Automation.Language.Parser]::ParseFile('" + file + "', [ref]$t, [ref]$e); 'errors=' + @($e).Count");
  assert.match(out, /errors=0/);
});

test('turning passwords off puts one setting before the first Match block, drops the commented default and changes nothing the second time', windowsOnly, async (t) => {
  const dir = scratch(t);
  const cfg = path.join(dir, 'sshd_config');
  const original = '#Port 22\r\n#PasswordAuthentication yes\r\nSubsystem sftp sftp-server.exe\r\n\r\nMatch Group administrators\r\n       AuthorizedKeysFile __PROGRAMDATA__/ssh/administrators_authorized_keys\r\n';
  writeFileSync(cfg, original);
  const first = await powershell("$cfg = '" + cfg + "'\n" + passwordsOffSnippet() + "\n'changed=' + $changed");
  assert.match(first, /changed=True/);
  const lines = readFileSync(cfg, 'utf8').split(/\r?\n/);
  const at = lines.indexOf('PasswordAuthentication no');
  assert.ok(at > 0 && at < lines.findIndex((l) => /^Match\b/.test(l)), 'set before the Match block');
  assert.equal(lines.filter((l) => /PasswordAuthentication/.test(l)).length, 1);
  assert.ok(lines.includes('Subsystem sftp sftp-server.exe') && lines.includes('Match Group administrators'));
  const stamp = statSync(cfg).mtimeMs;
  const second = await powershell("$cfg = '" + cfg + "'\n" + passwordsOffSnippet() + "\n'changed=' + $changed");
  assert.match(second, /changed=False/);
  assert.equal(statSync(cfg).mtimeMs, stamp, 'the file is not rewritten when nothing differs');
});

test('adding the key keeps the keys already there and adds nothing the second time', windowsOnly, async (t) => {
  const dir = scratch(t);
  const file = path.join(dir, 'administrators_authorized_keys');
  const other = 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIOTHEROTHEROTHEROTHEROTHEROTHEROTHER0000 other';
  writeFileSync(file, other + '\r\n');
  const script = "$f = '" + file + "'\n$key = '" + KEY + "'\n" + addKeySnippet() + "\n'changed=' + $changed";
  assert.match(await powershell(script), /changed=True/);
  assert.deepEqual(readFileSync(file, 'utf8').split(/\r?\n/).filter(Boolean), [other, KEY]);
  assert.match(await powershell(script), /changed=False/);
  assert.equal(readFileSync(file, 'utf8').split(/\r?\n/).filter(Boolean).length, 2);
});
