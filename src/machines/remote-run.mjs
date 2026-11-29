// agenv run: runs a command at a commit of a repository on another machine, in a free lane, and keeps a receipt. The runner half
// is runner-job.mjs; this half snapshots and sends the commit, starts the runner half, streams what it prints and writes the receipt.
// Exit codes: the command's own (0 passed, 1 failed), 2 refused to send, 70 the machine could not prepare, 75 no lane came free in
// time, 124 the time limit stopped the command.
import { randomBytes } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync, createWriteStream } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { run } from '../runtime.mjs';
import { gitIn } from '../git.mjs';
import { RunRefusal, withSendableCommit } from './snapshot-commit.mjs';

const JOB = path.join(path.dirname(fileURLToPath(import.meta.url)), 'runner-job.mjs');
const RESULT = '@@remote-run-result ';
const TIMEOUT_DEFAULT_MINUTES = 60;
// A caller waits for a lane at most two run limits, enough to lose one race for a freed lane to another waiter (lanes keep no queue).
const WAIT_DEFAULT_MINUTES = 2 * TIMEOUT_DEFAULT_MINUTES;

const jobText = (request) => 'globalThis.REQUEST = ' + JSON.stringify(request) + ';\n' + readFileSync(JOB, 'utf8');

// A repository's name on the runner is the folder of its main checkout, so every worktree of one repository shares one bare copy.
export async function repositoryName(git, root, env = process.env) {
  const common = await gitIn(git, root, ['rev-parse', '--path-format=absolute', '--git-common-dir'], env);
  const dir = common.ok ? path.dirname(common.out.trim()) : root;
  return path.basename(dir).replace(/[^A-Za-z0-9._-]/g, '_') || 'repository';
}

// Starts the runner half with a request. onLine receives every output line except the result line, which comes back parsed.
async function startRunner(transport, request, { onLine, log }) {
  let result = null;
  let pending = '';
  const forward = (text, final) => {
    pending += text;
    const lines = pending.split('\n');
    pending = final ? '' : lines.pop();
    for (const line of lines) {
      if (line.startsWith(RESULT)) { try { result = JSON.parse(line.slice(RESULT.length)); } catch { /* a result line cut short counts as no result */ } continue; }
      onLine(line + '\n');
    }
    // A progress bar redraws without a newline; show it unless it could be the start of the result line.
    if (pending.length > 4096 && !RESULT.startsWith(pending.slice(0, RESULT.length))) { onLine(pending); pending = ''; }
  };
  const timeoutMs = ((request.waitMinutes ?? 0) + (request.timeoutMinutes ?? 0) + 30) * 60_000;
  const done = await run({
    ...transport.command,
    input: jobText(request),
    timeoutMs: Math.max(60_000, Math.ceil(timeoutMs)),
    onData: (chunk, stream) => { log?.write(chunk); if (stream === 'stdout') forward(chunk.toString('utf8'), false); else onLine(chunk.toString('utf8')); },
  });
  forward('', true);
  return { result, exit: done.exit, error: done.error };
}

async function pushCommit(transport, sendable) {
  const args = ['push', '--no-verify', '--quiet', ...transport.pushArgs, transport.remoteUrl, sendable.commit + ':refs/remote-run/' + sendable.commit];
  for (let attempt = 1; ; attempt++) {
    const r = await gitIn(sendable.git, sendable.root, args, { ...sendable.gitEnv, ...transport.pushEnv });
    if (r.ok) return;
    // Two callers pushing the same commit at once race for the same ref lock; the loser tries again.
    if (attempt === 3) throw new RunRefusal('The commit could not be pushed to ' + transport.label + ': ' + r.err.trim());
    await new Promise((resolve) => setTimeout(resolve, 1500 * attempt));
  }
}

const stampOf = (date) => new Date(date.getTime() - date.getTimezoneOffset() * 60_000).toISOString().replace(/[-:]/g, '').replace(/\..*/, '').replace('T', '-');

// Shows which lanes of the machine are free and who holds the others.
export async function showLanes({ transportFor, root, lanes, onLine }) {
  const { exit } = await startRunner(transportFor('lanes'), { op: 'show', root, repo: 'lanes', laneCount: lanes }, { onLine });
  return { exit: exit ?? 1 };
}

export async function runOnMachine({ worktree, commit, holder, command, install, transportFor, root, repo, lanes, timeoutMinutes = TIMEOUT_DEFAULT_MINUTES, waitMinutes = WAIT_DEFAULT_MINUTES, systemTemp = false, env = process.env, receiptFile, receiptsDir, onLine }) {
  const started = new Date();
  const t0 = Date.now();
  return withSendableCommit({ worktree, commit, env }, async (sendable) => {
    const name = repo ?? (await repositoryName(sendable.git, sendable.root, env));
    const transport = transportFor(name);
    const who = (holder ?? path.basename(sendable.root)).replace(/[^A-Za-z0-9._-]/g, '_').slice(0, 60);
    const ensure = await startRunner(transport, { op: 'ensure', root, repo: name, laneCount: lanes }, { onLine });
    if (!ensure.result || ensure.result.exit !== 0) throw new RunRefusal('The machine at ' + transport.label + ' could not set up its copy of ' + name + (ensure.result?.error ? ': ' + ensure.result.error : ' (no answer: is it reachable, and is the key installed?)'));
    const tSnap = Date.now();
    await pushCommit(transport, sendable);
    const tPush = Date.now();
    onLine('agenv run: ' + sendable.commit.slice(0, 12) + (sendable.paths.length ? ' (a snapshot of ' + sendable.paths.length + ' uncommitted paths over ' + sendable.head.slice(0, 12) + ')' : '') + ' sent to ' + transport.label + ', running ' + command.join(' ') + '\n');
    const stamp = stampOf(started);
    const file = path.resolve(receiptFile ?? path.join(receiptsDir, stamp + '-' + sendable.commit.slice(0, 8) + '-' + name + '-' + randomBytes(2).toString('hex') + '.json'));
    mkdirSync(path.dirname(file), { recursive: true });
    const logFile = file.replace(/\.json$/, '') + '.log';
    const log = createWriteStream(logFile);
    const request = { op: 'run', root, repo: name, laneCount: lanes, commit: sendable.commit, holder: who, command, install, systemTemp, waitMinutes, timeoutMinutes };
    const { result, exit: sshExit } = await startRunner(transport, request, { onLine, log });
    await new Promise((resolve) => log.end(resolve));
    const ended = new Date();
    const exit = result?.exit ?? (sshExit === 0 ? 1 : sshExit ?? 1);
    const s = result?.summary ?? {};
    // The keys are those of the receipts the runner script this command replaces wrote, plus repo, command and install: a reader of those receipts reads these.
    const receipt = {
      tool: 'agenv run', started_at: started.toISOString(), ended_at: ended.toISOString(), seconds: (Date.now() - t0) / 1000,
      worktree: sendable.root, head: sendable.head, commit: sendable.commit, snapshot: sendable.paths.length ? { over: sendable.head, paths: sendable.paths } : null,
      kind: 'command', files: [], holder: who, concurrency: 1, repo: name, command, install: install ?? null,
      runner: { host: transport.label, machine: result?.runner ?? null, lane: result?.lane ?? null, versions: result?.versions ?? null },
      phases: { snapshot_s: (tSnap - t0) / 1000, push_s: (tPush - tSnap) / 1000, ...(result?.phases ?? {}) },
      tests: s.tests ?? null, pass: s.pass ?? null, fail: s.fail ?? null, cancelled: s.cancelled ?? null, skipped: s.skipped ?? null, todo: s.todo ?? null, duration_ms: s.duration_ms ?? null,
      exit_code: exit, error: result ? (result.error ?? null) : 'no result line from the runner (ssh exit ' + sshExit + ')', log: logFile,
    };
    writeFileSync(file, JSON.stringify(receipt, null, 1) + '\n');
    return { exit, receipt, receiptFile: file };
  });
}

export function summaryLine(r) {
  const s = r.receipt;
  const counts = s.pass === null ? '' : s.pass + ' passed, ' + s.fail + ' failed, ';
  if (r.exit === 0) return 'agenv run: passed, ' + counts + 'in ' + s.seconds.toFixed(1) + ' s on lane ' + (s.runner.lane ?? '?') + '. Receipt: ' + r.receiptFile;
  const why = { 1: 'the command failed', 70: 'the machine could not prepare the run' + (s.error ? ' (' + s.error + ')' : ''), 75: 'no lane came free in time; see which are taken with agenv run --show', 124: 'the time limit stopped the command' }[r.exit] ?? 'the command ended with exit ' + r.exit;
  return 'agenv run: stopped, ' + why + '. ' + counts + 'Exit ' + r.exit + ', receipt: ' + r.receiptFile;
}
