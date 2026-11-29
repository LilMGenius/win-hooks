// agenv run, the half that runs on the machine taking the work. The client (src/machines/remote-run.mjs) sends this file over SSH
// to `node --input-type=module -` with globalThis.REQUEST prepended, so the machine always runs the version its caller holds and
// keeps no copy of it. It takes a free lane, puts that lane's worktree of the repository's bare copy at the requested commit,
// runs the install steps and then the command, streams their output, and ends with one result line the client reads. Layout under
// the runner root: <repo>.git (bare copy), lanes/L<k>.lock (one lock per lane, shared by every repository so the lanes bound
// the whole machine), lanes/<repo>/L<k> (that lane's checkout) and tmp/<repo>-L<k> (its temp folder, emptied before every run).
// It imports nothing from agenv: the runner holds no copy of the product, and no sign-in, signing key or token.
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const req = globalThis.REQUEST;
const RESULT = '@@remote-run-result ';
// libuv's UV_FS_O_EXLOCK: Windows opens the lock file with share mode 0, so a second open fails EBUSY until the holder's process
// ends, however it ends, and a lane can never stay taken by a job that died (Node 26.10.0, checked 2026-11-29).
const EXLOCK = 0x10000000;
const ROOT = path.resolve(req.root);
const BARE = path.join(ROOT, req.repo + '.git');
const LANES = path.join(ROOT, 'lanes');
const say = (line) => process.stdout.write('[runner ' + new Date().toTimeString().slice(0, 8) + '] ' + line + '\n');
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const lockFile = (k) => path.join(LANES, 'L' + k + '.lock');
const holderFile = (k) => path.join(LANES, 'L' + k + '.holder.json');
const result = (fields) => process.stdout.write(RESULT + JSON.stringify(fields) + '\n');

class JobError extends Error {
  constructor(code, message) { super(message); this.code = code; }
}

function sh(cmd, args, opts = {}) {
  const r = spawnSync(cmd, args, { encoding: 'utf8', windowsHide: true, maxBuffer: 64 * 1024 * 1024, ...opts });
  if (r.error) throw r.error;
  return r;
}
function must(r, what) {
  if (r.status !== 0) throw new JobError('prepare', what + ' failed (exit ' + r.status + '): ' + String(r.stderr || r.stdout).trim().slice(-2000));
  return r;
}

function tryLock(file) {
  try { return fs.openSync(file, fs.constants.O_RDWR | fs.constants.O_CREAT | EXLOCK); }
  catch (e) { if (e.code === 'EBUSY') return null; throw e; }
}

function lanes() {
  const out = [];
  // A machine that has never run anything has no lanes folder; looking at it must not create one.
  if (!fs.existsSync(LANES)) return Array.from({ length: req.laneCount }, (_, i) => ({ lane: 'L' + (i + 1), state: 'free' }));
  for (let k = 1; k <= req.laneCount; k++) {
    const fd = tryLock(lockFile(k));
    if (fd !== null) { fs.closeSync(fd); out.push({ lane: 'L' + k, state: 'free' }); continue; }
    let holder = {};
    try { holder = JSON.parse(fs.readFileSync(holderFile(k), 'utf8')); } catch {}
    out.push({ lane: 'L' + k, state: 'held', ...holder });
  }
  return out;
}

async function takeLane() {
  const deadline = Date.now() + req.waitMinutes * 60_000;
  let told = 0;
  for (;;) {
    for (let k = 1; k <= req.laneCount; k++) {
      const fd = tryLock(lockFile(k));
      if (fd !== null) return { k, fd };
    }
    if (Date.now() > deadline) return null;
    // A status every 30 s keeps the caller's screen moving while it waits; trying every 2 s costs one failed open per lane.
    if (Date.now() - told >= (req.statusSeconds ?? 30) * 1000) {
      say('all ' + req.laneCount + ' lanes busy: ' + lanes().map((l) => l.lane + ' ' + (l.holder ?? l.state) + (l.since ? ' since ' + l.since.slice(11, 19) : '')).join(', '));
      told = Date.now();
    }
    await sleep(2000);
  }
}

let child = null;
function killChild() {
  if (child?.pid) sh('taskkill', ['/PID', String(child.pid), '/T', '/F']);
}
// The caller went away (its SSH connection closed): stop the run rather than hold the lane for nobody.
const brokenPipe = () => { killChild(); process.exit(141); };
process.stdout.on('error', brokenPipe);
process.stderr.on('error', brokenPipe);

// A command is an argument list started without a shell. node is this process's own node; npm is run through the npm that ships
// with it, because Node refuses to start a .cmd file without a shell; any other name must be a program Windows can start itself.
function resolveCommand(argv) {
  const [name, ...rest] = argv;
  if (name === 'node') return [process.execPath, rest];
  if (name === 'npm') return [process.execPath, [path.join(path.dirname(process.execPath), 'node_modules', 'npm', 'bin', 'npm-cli.js'), ...rest]];
  return [name, rest];
}

// Runs a command with its output streamed to the caller; resolves with its exit code and the last 256 KB of its stdout.
function stream(argv, opts, timeoutMs) {
  return new Promise((resolve) => {
    let tail = '';
    let timedOut = false;
    const [file, args] = resolveCommand(argv);
    try { child = spawn(file, args, { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'], ...opts }); }
    catch (e) { say('could not start ' + argv[0] + ': ' + e.message); resolve({ code: 127, tail }); return; }
    const timer = timeoutMs ? setTimeout(() => { timedOut = true; say('run limit of ' + timeoutMs / 60_000 + ' min reached, stopping it'); killChild(); }, timeoutMs) : null;
    child.stdout.on('data', (d) => { process.stdout.write(d); tail = (tail + d.toString('utf8')).slice(-262_144); });
    child.stderr.on('data', (d) => process.stderr.write(d));
    child.on('error', (e) => { say('could not run ' + argv[0] + ': ' + e.message); });
    child.on('close', (code) => { if (timer) clearTimeout(timer); child = null; resolve({ code: timedOut ? 124 : (code ?? 127), tail }); });
  });
}

function checkout(lane, commit) {
  const ok = fs.existsSync(path.join(lane, '.git')) && sh('git', ['-C', lane, 'checkout', '--quiet', '--detach', '--force', commit]).status === 0;
  if (!ok) {
    // A missing lane, or one a killed job left half-written (a stale index.lock): make it again from the bare repository.
    fs.rmSync(lane, { recursive: true, force: true });
    sh('git', ['-C', BARE, 'worktree', 'prune']);
    fs.mkdirSync(path.dirname(lane), { recursive: true });
    must(sh('git', ['-C', BARE, 'worktree', 'add', '--quiet', '--detach', '--force', lane, commit]), 'git worktree add');
  }
  // Every run starts from the commit's own files: what an earlier run wrote goes, the installed packages stay.
  must(sh('git', ['-C', lane, 'clean', '-ffdxq', '-e', 'node_modules']), 'git clean');
  const head = must(sh('git', ['-C', lane, 'rev-parse', 'HEAD']), 'git rev-parse').stdout.trim();
  if (head !== commit) throw new JobError('prepare', 'lane is at ' + head + ', expected ' + commit);
}

function parseSummary(text) {
  // The test runner prints its totals as "ℹ pass 3" in its spec form and as "# pass 3" in its TAP form, whichever the Node version and the terminal choose.
  const pick = (name) => {
    const m = [...text.matchAll(new RegExp('^(?:\u2139|#) ' + name + ' (\\d+(?:\\.\\d+)?)', 'gm'))].pop();
    return m ? Number(m[1]) : null;
  };
  return { tests: pick('tests'), pass: pick('pass'), fail: pick('fail'), cancelled: pick('cancelled'), skipped: pick('skipped'), todo: pick('todo'), duration_ms: pick('duration_ms') };
}

// A repository that keeps a package-lock.json and names no install step gets the same reproducible install its CI runs.
function installSteps(lane) {
  if (req.install?.length) return req.install;
  if (req.install === null || !fs.existsSync(path.join(lane, 'package-lock.json'))) return [];
  return [['npm', 'ci', '--ignore-scripts', '--no-audit', '--no-fund']];
}

async function main() {
  if (process.platform !== 'win32') { result({ exit: 70, error: 'this runner half locks lanes with a Windows open mode; a ' + process.platform + ' runner is not supported yet' }); return 70; }
  if (req.op === 'show') { process.stdout.write(JSON.stringify({ host: os.hostname(), lanes: lanes() }, null, 1) + '\n'); return 0; }
  if (req.op === 'ensure') {
    fs.mkdirSync(ROOT, { recursive: true });
    if (!fs.existsSync(BARE)) must(sh('git', ['init', '--bare', '--quiet', BARE]), 'git init --bare');
    result({ exit: 0, bare: BARE });
    return 0;
  }
  const t0 = Date.now();
  fs.mkdirSync(LANES, { recursive: true });
  const taken = await takeLane();
  if (!taken) { say('no lane came free within ' + req.waitMinutes + ' min'); result({ exit: 75, error: 'no free lane' }); return 75; }
  const { k } = taken;
  const tLane = Date.now();
  fs.writeFileSync(holderFile(k), JSON.stringify({ holder: req.holder, repo: req.repo, commit: req.commit, command: req.command[0], since: new Date().toISOString(), pid: process.pid }));
  const lane = path.join(LANES, req.repo, 'L' + k);
  const laneTmp = path.join(ROOT, 'tmp', req.repo + '-L' + k);
  say('lane L' + k + ' for ' + req.holder + ', ' + req.command.join(' ') + ' at ' + req.commit.slice(0, 12));
  const out = { lane: 'L' + k, repo: req.repo, commit: req.commit, runner: os.hostname(), versions: { node: process.version.slice(1) } };
  let code = 1;
  try {
    checkout(lane, req.commit);
    fs.rmSync(laneTmp, { recursive: true, force: true });
    fs.mkdirSync(laneTmp, { recursive: true });
    // The lane's own temp folder sits inside the runner root, which a machine may exclude from its virus scanner, and is emptied before every run.
    const env = { ...process.env, ...(req.env ?? {}), ...(req.systemTemp ? {} : { TEMP: laneTmp, TMP: laneTmp }) };
    // A run of the repository's own command starts clean: a test runner that started this job must not make the command's runner think it is a child of it.
    delete env.NODE_TEST_CONTEXT;
    for (const step of installSteps(lane)) {
      say('install: ' + step.join(' '));
      const done = await stream(step, { cwd: lane, env });
      if (done.code !== 0) throw new JobError('prepare', 'install step "' + step.join(' ') + '" failed (exit ' + done.code + ')');
    }
    const tRun = Date.now();
    out.phases = { wait_s: (tLane - t0) / 1000, prepare_s: (tRun - tLane) / 1000 };
    say('running ' + req.command.join(' '));
    const run = await stream(req.command, { cwd: lane, env }, req.timeoutMinutes * 60_000);
    out.phases.run_s = (Date.now() - tRun) / 1000;
    out.summary = parseSummary(run.tail);
    code = run.code;
  } catch (e) {
    say('failed: ' + (e?.message ?? e));
    out.error = String(e?.message ?? e);
    code = 70;
  } finally {
    try { fs.rmSync(holderFile(k), { force: true }); } catch {}
  }
  out.exit = code;
  result(out);
  return code;
}

process.exitCode = await main();
