// agenv run: runs a command at your commit on another machine, in a free lane there, and keeps a receipt. The machine holds no sign-in,
// signing key or token: your commit goes to a bare copy of the repository on it, and the command runs in a checkout of that commit.
// With --queue it starts queued agent sessions on the runners the fleet settings name whenever a slot is free there (queue.mjs), and
// --session, --sessions and --fetch start one such session by hand, show the sessions and bring one home (session.mjs); --routes keeps
// the relays and tunnels those sessions reach their model through (routes.mjs).
import path from 'node:path';
import { RunRefusal } from '../machines/snapshot-commit.mjs';
import { transportFactory } from '../machines/transport.mjs';
import { runOnMachine, showLanes, summaryLine } from '../machines/remote-run.mjs';
import { fillPass, readFleet, watchQueue } from '../machines/queue.mjs';
import { keepRoutes } from '../machines/routes.mjs';
import { fetchSession, readLoads, runnerIo, runnerTools, sessionStatus, startSession } from '../machines/session.mjs';
import { gitIn } from '../git.mjs';
import { acquire } from '../locks.mjs';
import { installStepsOf, UsageError } from './context.mjs';
import { observePluginRoots } from '../../plugins/win-hooks/src/heal.mjs';

const USAGE = 'usage: agenv run --host <ssh host | local> --runner-root <folder on that machine> [--lanes <n>] [--install "<command>"]... [--no-install] [--commit <sha>] [--holder <name>] [--timeout <minutes>] [--wait <minutes>] [--receipt <file>] <worktree> -- <command and arguments>\n       agenv run --show --host <ssh host | local> --runner-root <folder> [--lanes <n>]';
const FLEET_USAGE = [
  'usage: agenv run --queue <queue file> [--fleet <settings file>] [--watch | --shadow] [--skip <ids>] [--hold <ids>] [--release <ids>] [--retry <ids>]',
  '                 [--only <ids>] [--place <id>=<runner>,...] [--cap <n>] [--effort <id>=<level>,...]',
  '       agenv run --session <name> --runner <id | auto> --prompt <file> [--write] [--model <name>] [--effort <level>] [--minutes <n>] [--branch <name>] [--inputs <folder>] [--fleet <file>] [<checkout>@<commit>]',
  '       agenv run --sessions [--runner <id>] [--session <name>] [--fleet <file>]',
  '       agenv run --fetch <name> --runner <id> [--also <path>[=<name>]]... [--fleet <file>]',
  '       agenv run --routes [--fleet <file>]',
].join('\n');

function positive(label, value, fallback) {
  if (value === undefined) return fallback;
  const n = Number(value);
  if (!(n > 0)) throw new UsageError(label + ' takes a number above 0, got ' + value);
  return n;
}

export async function runCommand(values, m) {
  if (values.routes) return routesCommand(values, m);
  if (values.queue || values.session || values.sessions || values.fetch) return fleetCommand(values, m);
  const [worktree, ...command] = m.args ?? [];
  const host = values.host;
  const root = values['runner-root'];
  if (!host || !root) throw new UsageError('agenv run needs --host (an ssh host name, or local for a folder on this machine) and --runner-root (the folder on that machine that holds its copies and lanes).\n' + USAGE);
  const lanes = positive('--lanes', values.lanes, 1);
  if (!Number.isInteger(lanes)) throw new UsageError('--lanes takes a whole number, got ' + values.lanes);
  const lines = [];
  const onLine = (text) => (m.live && !values.json ? m.live(text) : lines.push(text.replace(/\n$/, '')));
  let reach;
  try { reach = await transportFactory({ host, root, env: m.env }); } catch (e) { throw new UsageError(e.message); }
  const { transportFor } = reach;
  if (values.show) {
    const shown = await showLanes({ transportFor, root: reach.root, lanes, onLine });
    return { status: shown.exit === 0 ? 'satisfied' : 'failed', exitCode: shown.exit, lines };
  }
  if (!worktree || !command.length) throw new UsageError('agenv run needs a worktree and, after --, the command to run there.\n' + USAGE);
  const install = installStepsOf(values);
  try {
    const done = await runOnMachine({
      worktree: path.resolve(worktree), commit: values.commit, holder: values.holder, command, install, transportFor,
      root: reach.root, lanes,
      timeoutMinutes: positive('--timeout', values.timeout, undefined), waitMinutes: positive('--wait', values.wait, undefined),
      systemTemp: Boolean(values['system-temp']), env: m.env, receiptFile: values.receipt?.[0], receiptsDir: path.join(m.stateRoot, 'receipts'), onLine,
    });
    onLine(summaryLine(done) + '\n');
    return { status: done.exit === 0 ? 'satisfied' : 'failed', exitCode: done.exit, receipt: done.receiptFile, lines };
  } catch (e) {
    if (!(e instanceof RunRefusal)) throw e;
    return { status: 'failed', exitCode: e.exitCode, error: e.message, lines: [...lines, 'agenv run: ' + e.message] };
  }
}

// The fleet settings live in the person's own file: --fleet, else fleet.json under agenv's state folder on this machine.
const fleetFileOf = (values, m) => path.resolve(values.fleet ?? path.join(m.stateRoot, 'fleet.json'));
function fleetOf(values, m, queueFile) {
  try { return readFleet(fleetFileOf(values, m), { queueFile, home: m.home }); } catch (e) { throw new UsageError(e.message + '\n' + FLEET_USAGE); }
}

// The routes keeper and the queue watcher each run once per settings file on a machine: a copy
// started while another holds the lock (a logon task beside a hand-started one, a second task run)
// exits before it touches a port, a tunnel or the state, with EXIT_HELD, so a task's failure
// restart tries again each minute and takes over once the other copy ends. The lock is
// proper-lockfile's (src/locks.mjs), refreshed while its holder lives and stale 10 s after it dies.
export const EXIT_HELD = 75;
async function once(m, key) {
  try { return await acquire([key], { lockRoot: path.join(m.stateRoot, 'locks'), retries: 0 }); }
  catch (e) { if (e.code === 'ELOCKED') return null; throw e; }
}
const held = (what, file) => ({ status: 'conflict', exitCode: EXIT_HELD, lines: ['agenv run ' + what + ': another copy already runs for ' + file + '; this one exits and changes nothing'] });

// --routes runs until stopped, like --watch: the relays answer and the tunnels are kept up while it runs.
async function routesCommand(values, m) {
  const fleet = fleetOf(values, m);
  if (!fleet.relays.length && !fleet.tunnels.length) throw new UsageError('The fleet settings name no relays and no tunnels for --routes to keep.\n' + FLEET_USAGE);
  const release = await once(m, 'run --routes ' + fleetFileOf(values, m).toLowerCase());
  if (!release) return held('--routes', fleetFileOf(values, m));
  const lines = [];
  const onLine = (line) => (m.live && !values.json ? m.live(line + '\n') : lines.push(line));
  try { await keepRoutes({ fleet, tools: await runnerTools(m.env), env: m.env, signal: m.signal, onLine }); }
  catch (e) { return { status: 'failed', exitCode: 1, error: e.message, lines: [...lines, 'agenv run --routes: ' + e.message] }; }
  finally { await release(); }
  return { status: 'cancelled', exitCode: 130, lines };
}

// The watcher is outside either host's versioned cache. In particular it can
// observe a standalone `codex plugin add` that never dispatches SessionStart.
function maintainLocalPluginRoots(note) {
  for (const fix of observePluginRoots()) note('win-hooks: ' + fix);
}

async function fleetCommand(values, m) {
  const lines = [];
  const onLine = (line) => (m.live && !values.json ? m.live(line + '\n') : lines.push(line));
  const io = await runnerIo(m.env, m.home);
  if (values.queue) {
    const queueFile = path.resolve(values.queue);
    const fleet = fleetOf(values, m, queueFile);
    const options = { skip: values.skip, hold: values.hold, release: values.release, retry: values.retry, only: values.only, place: values.place, cap: values.cap, effort: values.effort };
    if (options.cap !== undefined && !(Number(options.cap) > 0)) throw new UsageError('--cap takes a number above 0, got ' + options.cap);
    const ctx = { fleet, fleetFile: fleetFileOf(values, m), home: m.home, queueFile, options, shadow: Boolean(values.shadow), io, onLine };
    if (values.watch) {
      const release = await once(m, 'run --queue --watch ' + queueFile.toLowerCase());
      if (!release) return held('--queue --watch', queueFile);
      const beforePass = m.platform === 'win32' ? maintainLocalPluginRoots : undefined;
      try { await watchQueue(ctx, { signal: m.signal, beforePass }); } finally { await release(); }
      return { status: 'cancelled', exitCode: 130, lines };
    }
    try {
      const pass = await fillPass(ctx);
      return { status: 'satisfied', exitCode: 0, pass, lines };
    } catch (e) {
      return { status: 'failed', exitCode: 1, error: e.message, lines: [...lines, 'agenv run --queue: ' + e.message] };
    }
  }
  const fleet = fleetOf(values, m);
  const runnerNamed = (id) => {
    const r = fleet.runners.find((x) => x.id === id);
    if (!r) throw new UsageError('No runner ' + id + ' in the fleet settings; they name ' + fleet.runners.map((x) => x.id).join(', ') + '.\n' + FLEET_USAGE);
    return r;
  };
  if (values.sessions) {
    for (const r of values.runner ? [runnerNamed(values.runner)] : fleet.runners) {
      onLine('== ' + r.id);
      for (const l of (await sessionStatus(fleet, io.tools, r, values.session)).trim().split(/\r?\n/)) onLine(l);
    }
    return { status: 'satisfied', exitCode: 0, lines };
  }
  if (values.fetch) {
    if (!values.runner) throw new UsageError('--fetch needs the runner the session ran on, --runner <id>.\n' + FLEET_USAGE);
    const r = await fetchSession(fleet, io.tools, runnerNamed(values.runner), values.fetch, path.join(fleet.resultsDir, values.fetch), values.also ?? []);
    for (const l of r.lines) onLine(l);
    return { status: r.ok ? 'satisfied' : 'failed', exitCode: r.ok ? 0 : 70, lines };
  }
  if (!values.prompt || !values.runner) throw new UsageError('--session needs --prompt <file> and --runner <id | auto>.\n' + FLEET_USAGE);
  let runner;
  if (values.runner === 'auto') {
    const loads = await readLoads(fleet, io.tools);
    const room = fleet.runners.filter((r) => loads[r.id] && loads[r.id].running < r.cap && loads[r.id].freeGB >= r.minFreeGB).sort((a, b) => loads[a.id].running - loads[b.id].running || loads[b.id].freeGB - loads[a.id].freeGB);
    if (!room.length) return { status: 'failed', exitCode: 75, lines: ['Every runner is full (at its session cap or under its free memory floor); try again when one ends.'] };
    runner = room[0];
  } else runner = runnerNamed(values.runner);
  let repoDir = null, sha = null;
  const [work] = m.args ?? [];
  if (work) {
    const at = work.lastIndexOf('@');
    if (at < 1) throw new UsageError('The work to check out is <checkout>@<commit>, got ' + work + '.\n' + FLEET_USAGE);
    repoDir = path.resolve(work.slice(0, at));
    const resolved = await gitIn(io.tools.git, repoDir, ['rev-parse', '--verify', '--quiet', work.slice(at + 1) + '^{commit}'], m.env);
    sha = resolved.out.trim();
    if (!resolved.ok || !sha) throw new UsageError(work.slice(at + 1) + ' is no commit of ' + repoDir + '.');
  }
  const started = await startSession(fleet, io.tools, runner, {
    name: values.session, promptFile: path.resolve(values.prompt), repoDir, sha, mode: values.write ? 'write' : 'read', model: values.model ?? 'sonnet',
    effort: values.effort ?? null, minutes: Number(values.minutes ?? 60), branch: values.branch ?? null, inputsDir: values.inputs ? path.resolve(values.inputs) : null,
  });
  onLine(started.message);
  if (started.ok) onLine('watch: agenv run --sessions --runner ' + runner.id + ' --session ' + values.session + '   fetch: agenv run --fetch ' + values.session + ' --runner ' + runner.id);
  return { status: started.ok ? 'satisfied' : 'failed', exitCode: started.ok ? 0 : 70, lines };
}
