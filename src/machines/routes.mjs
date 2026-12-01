// The model routes a runner session reaches, kept from this machine by agenv run --routes. A relay listens on a loopback port here and
// carries each request that holds the placeholder token (routeToken in the fleet settings) on to a model proxy: with key cli-proxy-api it
// puts the first key of the cli-proxy-api config in the placeholder's place, kept in memory and never written or logged, and with no key
// the placeholder goes on to a proxy that takes any token. A tunnel is an ssh reverse forward that brings a runner's route port to a relay
// here, so a runner session names its route on its own loopback (routes in the fleet settings) and no key ever reaches the runner. Each
// relay writes one JSON line per request to its day's log, and the keeper one line per event to routesLog.
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { parseProcessList, processListCommand } from '../platform/startup.mjs';
import { run } from '../runtime.mjs';
import { ps } from './session.mjs';

const HOP_HEADERS = new Set(['host', 'connection', 'keep-alive', 'proxy-connection', 'transfer-encoding', 'upgrade']);
// A relay asks for its port again this often while another process holds it, so a relay started before the one it replaces is
// stopped takes the port within a quarter of a second of it coming free.
const BIND_RETRY_MS = 250;
// How often each runner is asked which tunnel ports listen there.
const CHECK_MS = 60_000;

// The key a relay with key cli-proxy-api puts in: the first api-keys entry of config.yaml in the proxy's home folder.
export function cliProxyKey(home) {
  if (!home) throw new Error('CLI_PROXY_API_HOME is not set, and a relay with key cli-proxy-api reads its key from the config.yaml there');
  const file = path.join(home, 'config.yaml');
  const lines = fs.readFileSync(file, 'utf8').split(/\r?\n/);
  const start = lines.findIndex((l) => /^api-keys:/.test(l));
  const entry = start >= 0 ? lines[start + 1] : undefined;
  if (!entry || !/^\s+-/.test(entry)) throw new Error('no api-keys entry in ' + file);
  return entry.replace(/^\s+-\s*/, '').trim().replace(/^["']|["']$/g, '');
}

// The headers sent on: hop headers dropped, the host set to the proxy's, and with a key the placeholder replaced by it in whichever
// header carried it.
export function upstreamHeaders(headers, { token, key, host }) {
  const out = {};
  for (const [name, value] of Object.entries(headers)) if (!HOP_HEADERS.has(name.toLowerCase())) out[name.toLowerCase()] = value;
  if (key && out.authorization === 'Bearer ' + token) out.authorization = 'Bearer ' + key;
  if (key && out['x-api-key'] === token) out['x-api-key'] = key;
  out.host = host;
  return out;
}

const carriesToken = (headers, token) => headers.authorization === 'Bearer ' + token || headers['x-api-key'] === token;

// One relay; resolves with its server once it listens. A request without the placeholder is refused before it reaches the proxy, and an
// answer is streamed back as it arrives, since a model answer is a server-sent event stream.
export function startRelay({ port, upstream, key = null, token = 'relay', logDir, now = () => new Date(), onWait = () => {}, signal }) {
  const target = new URL(upstream);
  const logLine = (entry) => {
    fs.mkdirSync(logDir, { recursive: true });
    fs.appendFileSync(path.join(logDir, now().toLocaleDateString('sv-SE') + '.jsonl'), JSON.stringify(entry) + '\n');
  };
  const server = http.createServer((req, res) => {
    const started = Date.now();
    const entry = { at: now().toISOString(), method: req.method, path: req.url, status: null, ms: null, reqBytes: 0, resBytes: 0, model: null, error: null };
    const done = () => { entry.ms = Date.now() - started; logLine(entry); };
    if (!carriesToken(req.headers, token)) {
      entry.status = 401;
      res.writeHead(401, { 'content-type': 'application/json' }).end('{"error":"the relay takes only the placeholder token"}');
      done();
      return;
    }
    const chunks = [];
    req.on('data', (c) => { chunks.push(c); entry.reqBytes += c.length; });
    req.on('end', () => {
      const body = Buffer.concat(chunks);
      if (body.length && body.length < 4 * 1024 * 1024) { try { entry.model = JSON.parse(body.toString('utf8')).model ?? null; } catch {} }
      const headers = upstreamHeaders(req.headers, { token, key, host: target.host });
      const up = http.request({ protocol: target.protocol, hostname: target.hostname, port: target.port, method: req.method, path: req.url, headers }, (upRes) => {
        entry.status = upRes.statusCode;
        const back = { ...upRes.headers };
        delete back.connection;
        delete back['keep-alive'];
        delete back['transfer-encoding'];
        res.writeHead(upRes.statusCode, back);
        res.flushHeaders();
        upRes.on('data', (c) => { entry.resBytes += c.length; res.write(c); });
        upRes.on('end', () => { res.end(); done(); });
        upRes.on('error', (e) => { entry.error = e.message; res.destroy(); done(); });
      });
      up.on('error', (e) => {
        entry.status = 502;
        entry.error = e.message;
        if (!res.headersSent) res.writeHead(502, { 'content-type': 'application/json' });
        res.end('{"error":"the relay could not reach the proxy"}');
        done();
      });
      up.end(body);
    });
  });
  return new Promise((resolve, reject) => {
    let waiting = false;
    const listen = () => server.listen(port, '127.0.0.1');
    server.once('listening', () => resolve(server));
    server.on('error', (e) => {
      if (e.code !== 'EADDRINUSE' || signal?.aborted) { reject(e); return; }
      if (!waiting) onWait();
      waiting = true;
      setTimeout(listen, BIND_RETRY_MS);
    });
    listen();
  });
}

export const forwardOf = (t) => '127.0.0.1:' + t.remote + ':127.0.0.1:' + t.local;
export const tunnelArgs = (t) => ['-o', 'BatchMode=yes', '-o', 'ExitOnForwardFailure=yes', '-o', 'ServerAliveInterval=15', '-o', 'ServerAliveCountMax=3', '-o', 'ConnectTimeout=15', '-N', '-R', forwardOf(t), t.host];
const tunnelName = (t) => t.runner + ' ' + t.remote + ' to ' + t.local;
const onAbort = (signal) => new Promise((resolve) => {
  if (signal?.aborted) resolve();
  else signal?.addEventListener('abort', () => resolve(), { once: true });
});

// The ssh processes already holding a tunnel, found by their command line in a list of { pid, args }: each tunnel's ssh outlives the
// keeper that started it, so the next keeper takes it over instead of starting a second one that the runner would refuse.
export function adoptTunnels(procs, tunnels) {
  const found = {};
  for (const p of procs) {
    const args = String(p.args ?? '').trim();
    for (const t of tunnels) if (args.includes(' -N ') && args.includes('-R ' + forwardOf(t) + ' ' + t.host) && args.endsWith(' ' + t.host)) found[tunnelName(t)] = p.pid;
  }
  return found;
}

// One tunnel kept up until the signal. An ssh that exits is logged and started again after 10 s, 10 s more for each exit within a minute
// of its start, at most a minute; one refused because its runner still listens on the port for an sshd whose client is gone has that
// sshd stopped first. On the signal the ssh keeps running, for the next keeper to adopt.
async function keepTunnel(t, s, { io, log, signal }) {
  const name = tunnelName(t);
  while (!signal?.aborted) {
    if (s.pid && io.alive(s.pid)) { await io.sleep(5000, signal); continue; }
    if (s.pid) log(name + ': ssh ' + s.pid + ' is gone');
    const child = io.startTunnel(tunnelArgs(t));
    Object.assign(s, { pid: child.pid, since: io.now(), closed: 0 });
    log(name + ': ssh ' + child.pid + ' started (-R ' + forwardOf(t) + ' ' + t.host + ')');
    const ended = await Promise.race([child.exited, onAbort(signal)]);
    if (!ended) return;
    const secs = Math.round((io.now() - s.since) / 1000);
    s.pid = null;
    log(name + ': ssh ' + child.pid + ' exited with ' + ended.code + ' after ' + secs + ' s' + (ended.err ? ': ' + ended.err : ''));
    if (/remote port forwarding failed/i.test(ended.err)) log(name + ': port ' + t.remote + ' on ' + t.host + ' was held: ' + ((await io.clearPort(t)) || 'no sshd listened there'));
    s.fails = secs < 60 ? s.fails + 1 : 0;
    await io.sleep(Math.min(60_000, 10_000 * Math.max(1, s.fails)), signal);
  }
}

// Ends the ssh that holds a tunnel only while that process number still runs the tunnel's ssh: a number is reused once its process
// ends, and an adopted ssh is only polled by number. A number that runs something else now is let go, and keepTunnel starts a new ssh.
async function endTunnel(t, s, io) {
  const holder = adoptTunnels(await io.processes(), [t])[tunnelName(t)];
  if (holder === s.pid) io.kill(s.pid);
  else s.pid = null;
}

// Every checkMs each runner is asked which tunnel ports listen there; a port closed for two readings while its ssh runs gets that ssh
// ended, and keepTunnel starts it again.
async function checkPorts(tunnels, state, { io, log, signal, checkMs }) {
  const down = {};
  while (!signal?.aborted) {
    await io.sleep(checkMs, signal);
    for (const host of new Set(tunnels.map((t) => t.host))) {
      if (signal?.aborted) return;
      const mine = tunnels.filter((t) => t.host === host);
      const r = await io.remote(host, '(Get-NetTCPConnection -State Listen -LocalPort ' + mine.map((t) => t.remote).join(',') + ' -ErrorAction SilentlyContinue | ForEach-Object { $_.LocalPort }) -join ","; exit 0');
      if (!r.ok) {
        if (!down[host]) log(host + ': the port check failed (' + (r.err || 'no answer') + ')');
        down[host] = true;
        continue;
      }
      if (down[host]) log(host + ': reachable again');
      down[host] = false;
      const open = new Set(r.out.trim().split(',').filter(Boolean).map(Number));
      for (const t of mine) {
        const s = state[tunnelName(t)];
        if (open.has(t.remote) || !s.pid || io.now() - s.since < checkMs) { s.closed = 0; continue; }
        s.closed += 1;
        if (s.closed < 2) continue;
        log(tunnelName(t) + ': port ' + t.remote + ' does not listen on ' + host + ' while ssh ' + s.pid + ' runs; restarting it');
        await endTunnel(t, s, io);
        s.closed = 0;
      }
    }
  }
}

// Every tunnel kept up until the signal, the ones an earlier keeper left running taken over.
export async function keepTunnels({ tunnels, io, log, signal, checkMs = CHECK_MS }) {
  if (!tunnels.length) return;
  const adopted = adoptTunnels(await io.processes(), tunnels);
  const state = Object.fromEntries(tunnels.map((t) => [tunnelName(t), { pid: adopted[tunnelName(t)] ?? null, since: io.now(), fails: 0, closed: 0 }]));
  log('tunnels: ' + tunnels.map((t) => tunnelName(t) + (adopted[tunnelName(t)] ? ' (ssh ' + adopted[tunnelName(t)] + ' taken over)' : '')).join(', '));
  await Promise.all([...tunnels.map((t) => keepTunnel(t, state[tunnelName(t)], { io, log, signal })), checkPorts(tunnels, state, { io, log, signal, checkMs })]);
}

// What the keeper does to processes, here and on the runners, in one object a test replaces.
export function routeIo(tools, platform = process.platform) {
  return {
    now: () => Date.now(),
    sleep: (ms, signal) => new Promise((resolve) => {
      const timer = setTimeout(resolve, ms);
      signal?.addEventListener('abort', () => { clearTimeout(timer); resolve(); }, { once: true });
    }),
    alive: (pid) => { try { process.kill(pid, 0); return true; } catch (e) { return e.code === 'EPERM'; } },
    kill: (pid) => { try { process.kill(pid); } catch {} },
    processes: async () => {
      const [executable, ...args] = processListCommand(platform);
      const r = await run({ executable, args, env: tools.env, timeoutMs: 60_000 });
      return r.exit === 0 ? parseProcessList(platform, r.stdout.text) : [];
    },
    startTunnel: (args) => {
      const child = spawn(tools.ssh, args, { stdio: ['ignore', 'ignore', 'pipe'], windowsHide: true, detached: true });
      let err = '';
      child.stderr.on('data', (d) => { err = (err + d).slice(-600); });
      const exited = new Promise((resolve) => {
        child.on('error', (e) => resolve({ code: null, err: e.message }));
        child.on('exit', (code) => resolve({ code, err: err.trim().replace(/\s+/g, ' ') }));
      });
      return { pid: child.pid, exited };
    },
    remote: (host, script) => ps(tools, host, script, 60_000),
    clearPort: async (t) => (await ps(tools, t.host, 'Get-NetTCPConnection -State Listen -LocalPort ' + t.remote + " -ErrorAction SilentlyContinue | ForEach-Object { $p = Get-Process -Id $_.OwningProcess -ErrorAction SilentlyContinue; if ($p -and $p.Name -match '^sshd') { Stop-Process -Id $p.Id -Force; 'stopped sshd ' + $p.Id } }", 60_000)).out.trim(),
  };
}

// agenv run --routes: every relay and tunnel the fleet settings name, until the signal. The keys are read before anything starts, so a
// relay that cannot get its key stops the command instead of running without it.
export async function keepRoutes({ fleet, tools, env = process.env, signal, onLine = () => {}, io = routeIo(tools) }) {
  const keys = fleet.relays.map((r) => (r.key === 'cli-proxy-api' ? cliProxyKey(env.CLI_PROXY_API_HOME) : null));
  fs.mkdirSync(path.dirname(fleet.routesLog), { recursive: true });
  const log = (text) => {
    const line = new Date().toLocaleString('sv-SE') + ' ' + text;
    fs.appendFileSync(fleet.routesLog, line + '\n');
    onLine(line);
  };
  log('routes ' + process.pid + ' start: ' + fleet.relays.length + ' relays, ' + fleet.tunnels.length + ' tunnels');
  const servers = [];
  const relays = fleet.relays.map((r, i) => startRelay({ ...r, key: keys[i], token: fleet.token, signal, onWait: () => log('relay ' + r.port + ': the port is held, taken once it is free') }).then(
    (server) => { servers.push(server); log('relay ' + r.port + ' to ' + r.upstream + (r.key ? ' with the ' + r.key + ' key' : '') + ', log in ' + r.logDir); },
    (e) => log('relay ' + r.port + ' failed: ' + e.message),
  ));
  await Promise.all([...relays, keepTunnels({ tunnels: fleet.tunnels, io, log, signal }), onAbort(signal)]);
  for (const server of servers) server.close();
  log('routes ' + process.pid + ' stopped; the tunnels keep running for the next keeper');
}
