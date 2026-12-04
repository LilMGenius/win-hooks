import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import net from 'node:net';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { main } from '../bin/agenv.mjs';
import { serveRuleName, closeServePort, openServePort, serveRuleExists } from '../src/machines/firewall.mjs';
import { toCidr } from '../src/machines/subnet.mjs';

// agenv machine detach takes the temporary setup server away and reads back that it is gone. The server here is a real second
// process, so ending it is a real kill, and the firewall steps run against the real firewall only where this shell may change it.
const BIN = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'bin', 'agenv.mjs');
const KEY = 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIEXAMPLEEXAMPLEEXAMPLEEXAMPLEEXAMPLEEXAMPLE0000 agenv-runner';
const scratch = (t) => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'agenv-detach-test-'));
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }));
  writeFileSync(path.join(dir, 'runner.pub'), KEY + '\n');
  return dir;
};
const until = async (check, ms = 15_000) => {
  const end = Date.now() + ms;
  for (;;) {
    const v = await check();
    if (v) return v;
    if (Date.now() > end) throw new Error('waited ' + ms + ' ms');
    await new Promise((r) => setTimeout(r, 50));
  }
};
const listening = (port) => new Promise((resolve) => {
  const s = net.connect({ host: '127.0.0.1', port }, () => { s.destroy(); resolve(true); });
  s.on('error', () => resolve(false));
});
const closedPort = () => new Promise((resolve) => { const s = net.createServer().listen(0, '127.0.0.1', () => { const { port } = s.address(); s.close(() => resolve(port)); }); });
const elevated = process.platform === 'win32' && spawnSync('net', ['session'], { windowsHide: true }).status === 0;

function startServer(dir, extra = []) {
  const child = spawn(process.execPath, [BIN, 'machine', 'serve', '--key-file', path.join(dir, 'runner.pub'), '--bind', '127.0.0.1', '--subnet', '127.0.0.0/8', '--minutes', '5', '--state-root', path.join(dir, 'state'), ...extra], { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
  child.exited = new Promise((resolve) => child.once('exit', (code) => resolve(code)));
  return child;
}
const stateOf = (dir) => path.join(dir, 'state', 'machine', 'serve.json');

test('a network is written back as its address and prefix, with the host bits dropped', () => {
  assert.equal(toCidr({ address: '192.0.2.5', netmask: '255.255.255.0' }), '192.0.2.0/24');
  assert.equal(toCidr({ address: '10.9.8.7', netmask: '255.240.0.0' }), '10.0.0.0/12');
  assert.equal(toCidr({ address: '127.0.0.1', netmask: '255.255.255.255' }), '127.0.0.1/32');
});

test('detach ends a running setup server, reads back that its port is closed and its record is gone', async (t) => {
  const dir = scratch(t);
  const child = startServer(dir);
  t.after(() => child.kill());
  const state = await until(() => existsSync(stateOf(dir)) && JSON.parse(readFileSync(stateOf(dir), 'utf8')));
  assert.equal(await listening(state.port), true);
  const out = await main(['machine', 'detach', '--state-root', path.join(dir, 'state')], { AGENV_STATE_ROOT: dir });
  assert.equal(out.exitCode, 0, out.text);
  assert.match(out.text, /closed/i);
  await child.exited;
  assert.equal(await listening(state.port), false);
  assert.ok(!existsSync(stateOf(dir)));
  const again = await main(['machine', 'detach', '--state-root', path.join(dir, 'state')], { AGENV_STATE_ROOT: dir });
  assert.equal(again.exitCode, 0);
  assert.match(again.text, /nothing/i);
});

test('a record whose process is gone, or whose process is alive but answers nothing on the port, is removed and nothing is killed', async (t) => {
  const dir = scratch(t);
  const state = path.join(dir, 'state');
  const write = async (pid) => {
    mkdirSync(path.join(state, 'machine'), { recursive: true });
    writeFileSync(stateOf(dir), JSON.stringify({ pid, host: '127.0.0.1', port: await closedPort(), token: 'x', endsAt: new Date().toISOString() }));
  };
  await write(2 ** 22 - 7);
  const gone = await main(['machine', 'detach', '--state-root', state], { AGENV_STATE_ROOT: dir });
  assert.equal(gone.exitCode, 0, gone.text);
  assert.match(gone.text, /was not running/i);
  assert.ok(!existsSync(stateOf(dir)));
  await write(process.pid);
  const reused = await main(['machine', 'detach', '--state-root', state], { AGENV_STATE_ROOT: dir });
  assert.equal(reused.exitCode, 0, reused.text);
  assert.match(reused.text, /left alone/i);
  assert.ok(!existsSync(stateOf(dir)));
  assert.doesNotThrow(() => process.kill(process.pid, 0), 'this process was not killed');
});

test('a firewall rule for the serving port is named agenv-, limited to the network and removed with the server', { skip: !elevated && 'this shell may not change the firewall' }, async (t) => {
  const dir = scratch(t);
  const child = startServer(dir, ['--open-firewall']);
  t.after(() => child.kill());
  // The server writes its record only after New-NetFirewallRule, whose first load of the NetSecurity
  // module on a cold hosted runner once passed the 15 s default (Windows qa run 47088511596). 180 s is the
  // bound the Windows Terminal adapter gives Get-AppxPackage for the same cold module load (over 60 s in
  // verify run 41748356045).
  const state = await until(() => existsSync(stateOf(dir)) && JSON.parse(readFileSync(stateOf(dir), 'utf8')), 180_000);
  assert.equal(state.firewallRule, serveRuleName(state.port));
  assert.equal(await serveRuleExists(state.firewallRule), true);
  const out = await main(['machine', 'detach', '--state-root', path.join(dir, 'state')], { AGENV_STATE_ROOT: dir });
  assert.equal(out.exitCode, 0, out.text);
  assert.match(out.text, /firewall rule/i);
  await child.exited;
  assert.equal(await serveRuleExists(state.firewallRule), false);
  // The same two steps by hand, for a port nothing serves: open, read, close, read again.
  const rule = await openServePort({ port: 54321, remote: '127.0.0.0/8' });
  assert.equal(rule.name, 'agenv-serve-54321');
  assert.equal(await serveRuleExists(rule.name), true);
  await closeServePort(rule.name);
  assert.equal(await serveRuleExists(rule.name), false);
});

test('a firewall rule name that is not agenv- plus letters, digits and hyphens is refused before anything runs', async () => {
  await assert.rejects(closeServePort("agenv-x'; calc"), /agenv-/);
  await assert.rejects(serveRuleExists('open-ssh'), /agenv-/);
});
