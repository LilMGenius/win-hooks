import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { main } from '../bin/agenv.mjs';
import { run } from '../src/runtime.mjs';
import { browserSkillKit, browserSkillSteps } from '../src/machines/browserskill.mjs';

// BrowserSkill on a machine the kit sets up. Nothing here reaches a network or registers a task: the installer's address is a server on
// this machine that serves a stand-in installer, and the task step is read as text and parsed as PowerShell.
const KIT = browserSkillKit();
const powershell = process.platform === 'win32' ? path.join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe') : null;
const windowsOnly = { skip: !powershell && 'the steps are Windows PowerShell' };
const scratch = (t) => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'agenv-bsk-test-'));
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }));
  return dir;
};
const ENV = { AGENV_STATE_ROOT: path.join(os.tmpdir(), 'agenv-bsk-test-unused') };
// The machine's own environment minus its PATH (any spelling of the name) and home, so a bsk already installed here is never found or touched.
const isolated = (home) => ({ ...Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^(path|userprofile|home)$/i.test(k))), USERPROFILE: home, HOME: home, Path: path.join(process.env.SystemRoot, 'System32') });
const step = (name) => browserSkillSteps(KIT).find((s) => s.name === name);

test('the pinned version, the installer address and the port are written once, in the product manifest, and every step takes them from it', () => {
  const manifest = JSON.parse(readFileSync(new URL('../manifest.json', import.meta.url), 'utf8'));
  assert.deepEqual(KIT, manifest.machineKit.browserSkill);
  assert.match(KIT.version, /^\d+\.\d+\.\d+$/);
  const all = browserSkillSteps(KIT).map((s) => s.script).join('\n');
  assert.ok(step('install').script.includes("'" + KIT.version + "'") && step('install').script.includes(KIT.installerUrl));
  assert.ok(!/__[A-Z]+__/.test(all), 'every placeholder is filled');
  for (const [file, text] of [['src', readFileSync(new URL('../src/machines/browserskill.mjs', import.meta.url), 'utf8')]]) {
    assert.ok(!text.includes(KIT.version) && !text.includes(String(KIT.daemonPort)), file + ' does not type the pinned values again');
  }
});

test('the daemon task is a per-user logon task named with the product prefix, with no time limit and one instance', () => {
  const text = step('daemon').script;
  assert.match(text, /conhost\.exe/);
  assert.match(text, /--headless powershell\.exe -NoProfile -NonInteractive -EncodedCommand/);
  assert.match(text, /New-ScheduledTaskTrigger -AtLogOn/);
  assert.match(text, /-LogonType Interactive -RunLevel Limited/);
  assert.match(text, /-ExecutionTimeLimit \(\[TimeSpan\]::Zero\)/);
  assert.match(text, /-MultipleInstances IgnoreNew/);
  assert.match(text, /-StartWhenAvailable/);
  assert.ok(text.includes("'" + KIT.taskName + "-'"));
  assert.ok(KIT.taskName.startsWith(JSON.parse(readFileSync(new URL('../manifest.json', import.meta.url), 'utf8')).taskPrefix));
});

test('every step parses as PowerShell', windowsOnly, async () => {
  for (const s of browserSkillSteps(KIT)) {
    const r = await run({
      executable: powershell, timeoutMs: 60_000,
      args: ['-NoProfile', '-NonInteractive', '-Command', '$e = $null; [void][System.Management.Automation.Language.Parser]::ParseInput([Console]::In.ReadToEnd(), [ref]$null, [ref]$e); if ($e.Count) { $e | ForEach-Object { $_.Message }; exit 1 }'],
      input: s.script,
    });
    assert.equal(r.exit, 0, s.name + ': ' + r.stdout.text + r.stderr.text);
  }
});

test('the install step runs the installer it was pointed at with the pinned version and ends only when the command line reports that version', windowsOnly, async (t) => {
  const dir = scratch(t);
  const asked = [];
  // The stand-in installer: puts a bsk.cmd that answers --version into the folder the real installer uses.
  const installer = [
    'New-Item -ItemType Directory -Force -Path "$env:USERPROFILE\\.local\\bin" | Out-Null',
    'Set-Content -Path "$env:USERPROFILE\\.local\\bin\\bsk.cmd" -Value ("@echo off`r`necho bsk " + $env:BSK_VERSION)',
  ].join('\n');
  const server = http.createServer((req, res) => { asked.push(req.url); res.end(installer); });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  t.after(() => server.close());
  const home = path.join(dir, 'home');
  mkdirSync(home);
  const script = browserSkillSteps({ ...KIT, installerUrl: 'http://127.0.0.1:' + server.address().port + '/install.ps1' }).find((s) => s.name === 'install').script;
  const ran = () => run({
    executable: powershell, timeoutMs: 60_000, env: isolated(home),
    args: ['-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(script, 'utf16le').toString('base64')],
  });
  const first = await ran();
  assert.equal(first.exit, 0, first.stdout.text + first.stderr.text);
  assert.match(first.stdout.text, new RegExp('@@agenv-bsk cli bsk ' + KIT.version.replaceAll('.', '\\.')));
  assert.deepEqual(asked, ['/install.ps1'], first.stdout.text + first.stderr.text);
  assert.ok(existsSync(path.join(home, '.local', 'bin', 'bsk.cmd')));
  const second = await ran();
  assert.equal(second.exit, 0);
  assert.equal(asked.length, 1, 'a machine already at the pinned version is not fetched from again');
});

test('agenv machine browser-skill --print writes the steps and the owner\'s one hand, and runs and installs nothing', async () => {
  const out = await main(['machine', 'browser-skill', '--print'], ENV);
  assert.equal(out.exitCode, 0);
  for (const s of browserSkillSteps(KIT)) assert.ok(out.text.includes(s.script.split('\n')[0]) || out.text.includes(s.name), s.name);
  assert.ok(out.text.includes(KIT.extensionStoreUrl), 'the store link is given for the extension, the one step the owner does');
  assert.equal((await main(['machine', 'browser-skill'], ENV)).exitCode, 2, 'without --host it asks for one');
});
