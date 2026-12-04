// The routes keeper and the queue watcher run once per settings file: a second copy, as a logon task
// started beside a hand-started keeper, exits with EXIT_HELD before it opens a port, a tunnel or a log
// line, and the first keeps running. Both copies are real agenv processes.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { EXIT_HELD } from '../src/commands/run.mjs';

const AGENV = path.join(import.meta.dirname, '..', 'bin', 'agenv.mjs');

const freePort = () => new Promise((resolve) => { const s = net.createServer().listen(0, '127.0.0.1', () => { const { port } = s.address(); s.close(() => resolve(port)); }); });
const until = async (ok, ms = 20_000) => { for (const end = Date.now() + ms; Date.now() < end; await new Promise((r) => setTimeout(r, 100))) if (ok()) return true; return false; };

function setup(t, extra = {}) {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'agenv-once-'));
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5 }));
  return { dir, state: path.join(dir, 'state'), fleet: path.join(dir, 'fleet.json'), routesLog: path.join(dir, 'routes.log'), ...extra };
}

test('a second routes keeper exits before it touches a port or the log, and the first keeps running', async (t) => {
  const s = setup(t);
  const port = await freePort();
  writeFileSync(s.fleet, JSON.stringify({ runners: [{ id: 'RUNNER-A', host: 'runner-a.example' }], runnerRoot: 'C:/runner', workspace: s.dir, agentCli: 'agents/cli/agent.exe', routes: { claude: 'http://127.0.0.1:' + port }, routesLog: s.routesLog, relays: [{ port, upstream: 'http://127.0.0.1:9' }] }));
  const args = [AGENV, 'run', '--routes', '--fleet', s.fleet, '--state-root', s.state];
  const first = spawn(process.execPath, args, { stdio: 'ignore', windowsHide: true });
  t.after(() => first.kill());
  assert.ok(await until(() => existsSync(s.routesLog) && /relay \d+ to/.test(readFileSync(s.routesLog, 'utf8'))), 'the first keeper starts its relay');
  const second = spawnSync(process.execPath, args, { encoding: 'utf8', windowsHide: true, timeout: 60_000 });
  assert.equal(second.status, EXIT_HELD, second.stdout + second.stderr);
  assert.match(second.stdout + second.stderr, /another copy already runs/);
  assert.equal(first.exitCode, null, 'the first keeper still runs');
  assert.equal(readFileSync(s.routesLog, 'utf8').match(/ start: /g).length, 1, 'only the first keeper wrote its start');
});

test('a second queue watcher exits before its first pass', async (t) => {
  const s = setup(t);
  const queue = path.join(s.dir, 'queue.json');
  writeFileSync(queue, JSON.stringify({ units: [] }));
  writeFileSync(s.fleet, JSON.stringify({ runners: [{ id: 'RUNNER-A', host: 'runner-a.example' }], runnerRoot: 'C:/runner', workspace: s.dir, agentCli: 'agents/cli/agent.exe', routes: { claude: 'http://127.0.0.1:9' } }));
  const args = [AGENV, 'run', '--queue', queue, '--watch', '--fleet', s.fleet, '--state-root', s.state];
  const first = spawn(process.execPath, args, { stdio: 'ignore', windowsHide: true });
  t.after(() => first.kill());
  assert.ok(await until(() => existsSync(path.join(s.state, 'locks'))), 'the first watcher takes its lock');
  const second = spawnSync(process.execPath, args, { encoding: 'utf8', windowsHide: true, timeout: 60_000 });
  assert.equal(second.status, EXIT_HELD, second.stdout + second.stderr);
  assert.match(second.stdout + second.stderr, /--queue --watch: another copy already runs/);
  assert.equal(first.exitCode, null, 'the first watcher still runs');
});
