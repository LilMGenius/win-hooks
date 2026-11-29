import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { main } from '../bin/agenv.mjs';
import { bootstrapScript } from '../src/machines/bootstrap-script.mjs';

// agenv machine bootstrap and serve, driven through the same entry point the terminal uses.
// bootstrap writes nothing, so its calls only need a state root to exist as a setting.
const ENV = { AGENV_STATE_ROOT: path.join(os.tmpdir(), 'agenv-machine-test-unused') };
const KEY = 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIEXAMPLEEXAMPLEEXAMPLEEXAMPLEEXAMPLEEXAMPLE0000 agenv-runner';
const scratch = (t) => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'agenv-machine-test-'));
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }));
  return dir;
};
const fetchText = (port, route) => new Promise((resolve, reject) => {
  http.get({ host: '127.0.0.1', port, path: route, agent: false }, (res) => {
    let body = '';
    res.on('data', (c) => (body += c));
    res.on('end', () => resolve({ status: res.statusCode, body }));
  }).on('error', reject);
});
const until = async (check, ms = 10_000) => {
  const end = Date.now() + ms;
  for (;;) {
    const v = check();
    if (v) return v;
    if (Date.now() > end) throw new Error('waited ' + ms + ' ms for the server');
    await new Promise((r) => setTimeout(r, 25));
  }
};

test('bootstrap prints the script for the key in the file and refuses a file that holds anything but a public key', async (t) => {
  const dir = scratch(t);
  const pub = path.join(dir, 'runner.pub');
  writeFileSync(pub, KEY + '\n');
  const ok = await main(['machine', 'bootstrap', '--key-file', pub, '--also-allow', '100.64.0.0/10'], ENV);
  assert.equal(ok.exitCode, 0);
  assert.equal(ok.text, bootstrapScript({ publicKey: KEY, alsoAllow: ['100.64.0.0/10'] }).trimEnd());
  const header = '-----BEGIN ' + 'OPENSSH PRIVATE KEY-----';
  writeFileSync(pub, header + '\nAAAA\n' + header.replace('BEGIN', 'END') + '\n');
  const bad = await main(['machine', 'bootstrap', '--key-file', pub], ENV);
  assert.equal(bad.exitCode, 2);
  assert.match(bad.text, /public key/i);
  assert.ok(!bad.text.includes('BEGIN'), 'the refused file is not echoed');
  assert.equal((await main(['machine', 'bootstrap'], ENV)).exitCode, 2);
  assert.equal((await main(['machine', 'frobnicate'], ENV)).exitCode, 2);
});

test('serve prints one line to paste, hands the script over once, logs the request without its token and leaves nothing running', async (t) => {
  const dir = scratch(t);
  const pub = path.join(dir, 'runner.pub');
  writeFileSync(pub, KEY + '\n');
  const stateRoot = path.join(dir, 'state');
  const stateFile = path.join(stateRoot, 'machine', 'serve.json');
  const done = main(['machine', 'serve', '--key-file', pub, '--bind', '127.0.0.1', '--subnet', '127.0.0.0/8', '--once', '--minutes', '1', '--state-root', stateRoot], ENV);
  const state = await until(() => existsSync(stateFile) && JSON.parse(readFileSync(stateFile, 'utf8')));
  assert.equal(state.host, '127.0.0.1');
  assert.equal(state.pid, process.pid);
  const wrong = await fetchText(state.port, '/nope');
  assert.equal(wrong.status, 404);
  const fetched = await fetchText(state.port, '/' + state.token);
  assert.deepEqual([fetched.status, fetched.body], [200, bootstrapScript({ publicKey: KEY })]);
  const out = await done.catch((e) => { throw e; });
  assert.equal(out.exitCode, 0);
  const line = out.text.split('\n').find((l) => l.includes('| iex'));
  const m = /irm http:\/\/127\.0\.0\.1:(\d+)\/([0-9a-f]+) \| iex/.exec(line ?? '');
  assert.ok(m, 'the one line to paste is printed: ' + out.text);
  assert.equal(Number(m[1]), state.port);
  assert.ok(!existsSync(stateFile), 'the state file is removed when the server ends');
  const log = readFileSync(path.join(stateRoot, 'machine', 'serve.log'), 'utf8');
  assert.ok(!log.includes(m[2]), 'the token is never written to the log');
});

test('serve explains what to add when the address it is told to use is not on a private network card', async (t) => {
  const dir = scratch(t);
  const pub = path.join(dir, 'runner.pub');
  writeFileSync(pub, KEY + '\n');
  const out = await main(['machine', 'serve', '--key-file', pub, '--bind', '127.0.0.1', '--state-root', path.join(dir, 'state')], ENV);
  assert.equal(out.exitCode, 2);
  assert.match(out.text, /--subnet/);
});
