import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { once } from 'node:events';
import { readFleet } from '../src/machines/queue.mjs';
import { adoptTunnels, cliProxyKey, keepTunnels, startRelay, tunnelArgs } from '../src/machines/routes.mjs';

// The routes agenv run --routes keeps (docs/QUEUE.md, the model routes). Every value is invented: the key, hosts, ports and folders.
const KEY = 'test-key-' + 'x'.repeat(24);
const temp = (t, prefix) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
};
const logLines = (dir) => fs.readdirSync(dir).flatMap((f) => fs.readFileSync(path.join(dir, f), 'utf8').trim().split('\n')).map((l) => JSON.parse(l));
const settle = async (ok) => { for (let i = 0; i < 2000 && !ok(); i++) await new Promise((r) => setImmediate(r)); };

// A model proxy that records what reached it and answers with the given handler.
async function proxy(t, answer) {
  const seen = [];
  const server = http.createServer(async (req, res) => {
    for await (const part of req) void part;
    seen.push({ auth: req.headers.authorization ?? null, apiKey: req.headers['x-api-key'] ?? null });
    await answer(req, res);
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => { server.closeAllConnections(); server.close(); });
  return { seen, url: 'http://127.0.0.1:' + server.address().port };
}

// Processes as the keeper sees them, on a clock that moves only when the keeper sleeps; startTunnel hands out ssh children whose end
// the test decides through ends (a list of { code, err } in start order, or null for one that keeps running).
function fakeIo({ procs = [], ends = [], listening = '' } = {}) {
  const io = { clock: 0, started: [], killed: [], cleared: [], children: [] };
  return Object.assign(io, {
    now: () => io.clock,
    sleep: async (ms) => { io.clock += ms; await new Promise((r) => setImmediate(r)); },
    alive: (pid) => !io.killed.includes(pid) && (procs.some((p) => p.pid === pid) || io.children.some((c) => c.pid === pid && !c.ended)),
    kill: (pid) => { io.killed.push(pid); io.children.find((c) => c.pid === pid)?.end({ code: 1, err: '' }); },
    processes: async () => procs,
    startTunnel: (args) => {
      const child = { pid: 900 + io.started.length, ended: false };
      child.exited = new Promise((resolve) => { child.end = (how) => { child.ended = true; resolve(how); }; });
      const end = ends[io.started.length];
      io.started.push(args);
      io.children.push(child);
      if (end) child.end(end);
      return child;
    },
    remote: async () => ({ ok: true, out: listening, err: '' }),
    clearPort: async (t) => { io.cleared.push(t.host + ':' + t.remote); return 'stopped sshd 77'; },
  });
}
const TUNNEL = { runner: 'RUNNER-A', host: 'runner-a.example', remote: 7001, local: 7101 };

test('relay: the placeholder reaches the proxy as the key, the answer streams as it comes, any other token is refused first, and no log line holds the key', async (t) => {
  let release;
  const gate = new Promise((r) => { release = r; });
  const up = await proxy(t, async (req, res) => {
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.write('event: one\ndata: {}\n\n');
    if (req.url.includes('stream')) await gate;
    res.end('event: two\ndata: {}\n\n');
  });
  const logDir = temp(t, 'relay-log-');
  const relay = await startRelay({ port: 0, upstream: up.url, key: KEY, logDir });
  t.after(() => relay.close());
  const at = 'http://127.0.0.1:' + relay.address().port;
  const refused = await fetch(at + '/v1/messages', { method: 'POST', headers: { authorization: 'Bearer ' + KEY }, body: '{}' });
  assert.equal(refused.status, 401);
  assert.equal(up.seen.length, 0);
  const res = await fetch(at + '/v1/messages?stream', { method: 'POST', headers: { authorization: 'Bearer relay', 'content-type': 'application/json' }, body: JSON.stringify({ model: 'model-a', stream: true }) });
  assert.equal(res.status, 200);
  const reader = res.body.getReader();
  assert.match(new TextDecoder().decode((await reader.read()).value), /event: one/);
  release();
  let rest = '';
  for (;;) {
    const { value, done } = await reader.read();
    if (done) break;
    rest += new TextDecoder().decode(value);
  }
  assert.match(rest, /event: two/);
  await (await fetch(at + '/v1/messages', { method: 'POST', headers: { 'x-api-key': 'relay' }, body: '{}' })).text();
  assert.deepEqual(up.seen.map((s) => [s.auth, s.apiKey]), [['Bearer ' + KEY, null], [null, KEY]]);
  const lines = logLines(logDir);
  assert.deepEqual(lines.map((l) => l.status), [401, 200, 200]);
  assert.equal(lines[1].model, 'model-a');
  assert.ok(!JSON.stringify(lines).includes(KEY), 'no log line holds the key');
});

test('relay: with no key the placeholder goes on to the proxy, and a port another process holds is taken the moment it is free', async (t) => {
  const up = await proxy(t, async (req, res) => res.end('ok'));
  const holder = net.createServer();
  holder.listen(0, '127.0.0.1');
  await once(holder, 'listening');
  t.after(() => { if (holder.listening) holder.close(); });
  const port = holder.address().port;
  let waits = 0;
  const starting = startRelay({ port, upstream: up.url, logDir: temp(t, 'relay-log-'), onWait: () => { waits += 1; } });
  await new Promise((r) => setTimeout(r, 700));
  assert.equal(waits, 1, 'the wait is noted once');
  holder.close();
  const relay = await starting;
  t.after(() => relay.close());
  assert.equal(relay.address().port, port);
  const res = await fetch('http://127.0.0.1:' + port + '/v1/models', { headers: { authorization: 'Bearer relay' } });
  assert.equal(await res.text(), 'ok');
  assert.deepEqual(up.seen.map((s) => s.auth), ['Bearer relay']);
});

test('key: a relay with key cli-proxy-api reads the first api-keys entry of the proxy config, and a config with none stops it', (t) => {
  const home = temp(t, 'proxy-home-');
  fs.writeFileSync(path.join(home, 'config.yaml'), 'port: 7200\napi-keys:\n  - "' + KEY + '"\n  - second-key\n');
  assert.equal(cliProxyKey(home), KEY);
  fs.writeFileSync(path.join(home, 'config.yaml'), 'port: 7200\n');
  assert.throws(() => cliProxyKey(home), /no api-keys entry/);
  assert.throws(() => cliProxyKey(undefined), /CLI_PROXY_API_HOME is not set/);
});

test('tunnels: an ssh holding a tunnel is taken over by its command line, and an ssh for another port, another runner or without -N is not', () => {
  const other = { runner: 'RUNNER-B', host: 'runner-b.example', remote: 7001, local: 7101 };
  const ssh = (args) => '"/usr/bin/ssh" ' + args.join(' ');
  const procs = [
    { pid: 11, args: ssh(tunnelArgs(TUNNEL)) },
    { pid: 12, args: ssh(['-N', '-R', '127.0.0.1:7002:127.0.0.1:7101', 'runner-b.example']) },
    { pid: 13, args: ssh(['-R', '127.0.0.1:7001:127.0.0.1:7101', 'runner-b.example']) },
    { pid: 14, args: 'node keeper.mjs' },
  ];
  assert.deepEqual(adoptTunnels(procs, [TUNNEL, other]), { 'RUNNER-A 7001 to 7101': 11 });
});

test('tunnels: an ssh that exits starts again with the same forward, and one the runner refused because its port was held has that listener cleared first', async () => {
  const io = fakeIo({ ends: [{ code: 255, err: 'Error: remote port forwarding failed for listen port 7001' }, null], listening: '7001' });
  const lines = [];
  const stop = new AbortController();
  const keeping = keepTunnels({ tunnels: [TUNNEL], io, log: (l) => lines.push(l), signal: stop.signal, checkMs: 60_000 });
  await settle(() => io.started.length === 2);
  stop.abort();
  await keeping;
  assert.deepEqual(io.started, [tunnelArgs(TUNNEL), tunnelArgs(TUNNEL)]);
  assert.deepEqual(io.cleared, ['runner-a.example:7001']);
  assert.ok(lines.some((l) => /port 7001 on runner-a\.example was held: stopped sshd 77/.test(l)), lines.join('\n'));
  assert.deepEqual(io.killed, [], 'a tunnel whose port listens is left alone');
});

test('tunnels: a port closed on its runner for two readings while its ssh runs gets that ssh restarted', async () => {
  const io = fakeIo({ procs: [{ pid: 50, args: 'ssh ' + tunnelArgs(TUNNEL).join(' ') }], listening: '' });
  const lines = [];
  const stop = new AbortController();
  const keeping = keepTunnels({ tunnels: [TUNNEL], io, log: (l) => lines.push(l), signal: stop.signal, checkMs: 60_000 });
  await settle(() => io.started.length === 1);
  stop.abort();
  await keeping;
  assert.match(lines[0], /RUNNER-A 7001 to 7101 \(ssh 50 taken over\)/);
  assert.equal(io.killed[0], 50);
  assert.ok(lines.some((l) => /does not listen on runner-a\.example while ssh 50 runs; restarting it/.test(l)), lines.join('\n'));
  assert.deepEqual(io.started[0], tunnelArgs(TUNNEL));
});

test('tunnels: a closed port never ends a process that took the number of a tunnel\'s ssh after it ended; a new ssh starts instead', async () => {
  const procs = [{ pid: 60, args: 'ssh ' + tunnelArgs(TUNNEL).join(' ') }];
  const io = fakeIo({ procs, listening: '' });
  const lines = [];
  const stop = new AbortController();
  const keeping = keepTunnels({ tunnels: [TUNNEL], io, log: (l) => lines.push(l), signal: stop.signal, checkMs: 60_000 });
  await settle(() => lines.length > 0);
  procs[0] = { pid: 60, args: 'C:/Program Files/editor/editor.exe notes.txt' };
  await settle(() => io.started.length === 1);
  stop.abort();
  await keeping;
  assert.deepEqual(io.killed, [], 'the process now holding number 60 is left alone');
  assert.deepEqual(io.started[0], tunnelArgs(TUNNEL));
});

test('settings: relays and tunnels come from the fleet file with their defaults, and a relay to another machine or a tunnel to an unknown runner is refused', (t) => {
  const dir = temp(t, 'fleet-');
  const file = path.join(dir, 'fleet.json');
  const base = { runners: [{ id: 'RUNNER-A', host: 'runner-a.example' }], runnerRoot: 'C:/runner', workspace: dir, agentCli: 'agents/cli/agent.exe', routes: { claude: 'http://127.0.0.1:7001' } };
  const write = (more) => fs.writeFileSync(file, JSON.stringify({ ...base, ...more }));
  write({ relays: [{ port: 7101, upstream: 'http://127.0.0.1:7200', key: 'cli-proxy-api' }, { port: 7102, upstream: 'http://127.0.0.1:7300', logDir: path.join(dir, 'gpt') }], tunnels: [{ runner: 'RUNNER-A', remote: 7001, local: 7101 }] });
  const fleet = readFleet(file);
  assert.deepEqual(fleet.relays, [
    { port: 7101, upstream: 'http://127.0.0.1:7200', key: 'cli-proxy-api', logDir: path.join(dir, 'relay-logs', '7101') },
    { port: 7102, upstream: 'http://127.0.0.1:7300', key: null, logDir: path.join(dir, 'gpt') },
  ]);
  assert.deepEqual(fleet.tunnels, [{ runner: 'RUNNER-A', host: 'runner-a.example', remote: 7001, local: 7101 }]);
  assert.equal(fleet.routesLog, path.join(dir, 'routes.log'));
  write({});
  assert.deepEqual([readFleet(file).relays, readFleet(file).tunnels], [[], []]);
  write({ relays: [{ port: 7101, upstream: 'http://proxy.example:7200', key: 'cli-proxy-api' }] });
  assert.throws(() => readFleet(file), /need relays/);
  write({ tunnels: [{ runner: 'RUNNER-Z', remote: 7001, local: 7101 }] });
  assert.throws(() => readFleet(file), /need tunnels/);
});
