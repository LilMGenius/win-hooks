// The one place agenv touches the filesystem roots and starts processes.
// Two roots are kept apart: the application root holds what the package ships, the data root
// holds one person's profile. Both are explicit absolute paths; nothing is guessed from the
// working directory or the home directory, so where a command runs never changes what it reads.
// Processes start from an absolute executable and an argument array with no shell, hidden on
// Windows, bounded by a deadline that ends the whole process tree, and are reported only after
// both output streams close.
import { execFileSync, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, lstatSync, mkdtempSync, realpathSync, rmSync, statSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export class RuntimeError extends Error {
  constructor(code, message) {
    super(message);
    this.code = code;
  }
}

function absoluteDirectory(label, value) {
  if (typeof value !== 'string' || !value) throw new RuntimeError('root-missing', label + ' is required');
  if (!path.isAbsolute(value)) throw new RuntimeError('root-relative', label + ' must be an absolute path: ' + value);
  if (!existsSync(value) || !statSync(value).isDirectory()) throw new RuntimeError('root-absent', label + ' is not a directory: ' + value);
  return realpathSync(value);
}

// The data root comes from the caller's flag, else the variable the product manifest names;
// a run with neither stops, so a scheduler's bare environment fails loudly instead of reading
// whatever home directory it was given.
export function selectDataRoot({ flag, env = process.env, variable = 'AGENV_DATA_ROOT' } = {}) {
  const chosen = flag ?? env[variable];
  if (!chosen) throw new RuntimeError('root-missing', 'no profile data root: pass --data-root or set ' + variable);
  const root = absoluteDirectory('data root', chosen);
  if (!existsSync(path.join(root, 'manifest.json'))) throw new RuntimeError('root-not-profile', 'no profile manifest.json in data root: ' + root);
  return root;
}

// Several configured roots can name one directory through different spellings or links; each
// real directory is kept once, in the order first given (arcadia thingsflow#4, PR#8).
export function uniqueRoots(roots) {
  const seen = new Set();
  const out = [];
  for (const r of roots) {
    const real = absoluteDirectory('root', r);
    const key = process.platform === 'win32' ? real.toLowerCase() : real;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(real);
  }
  return out;
}

export function createRuntime({ applicationRoot, dataRoot } = {}) {
  const app = absoluteDirectory('application root', applicationRoot);
  const data = dataRoot === undefined ? null : absoluteDirectory('data root', dataRoot);
  const within = (root, label, relative) => {
    if (!root) throw new RuntimeError('root-missing', label + ' is not set');
    if (typeof relative !== 'string' || !relative || path.isAbsolute(relative) || /^[A-Za-z]:/.test(relative)) throw new RuntimeError('path-escape', label + ' path must be relative: ' + relative);
    const full = path.resolve(root, relative);
    const rel = path.relative(root, full);
    if (rel === '' || rel.startsWith('..') || path.isAbsolute(rel)) throw new RuntimeError('path-escape', label + ' path leaves its root: ' + relative);
    return full;
  };
  return Object.freeze({
    applicationRoot: app,
    dataRoot: data,
    resource: (relative) => within(app, 'application', relative),
    profilePath: (relative) => within(data, 'profile', relative),
  });
}

// A read-only probe (a version query, a process listing) still lets the tool it starts write its
// own caches into the home directory: PowerShell writes startup and module caches on every run.
// Probes therefore run with the home and app-data locations pointed at a disposable directory
// that is removed afterwards, so inspecting a machine leaves its home as it was.
export async function probe(env, fn) {
  const scratch = mkdtempSync(path.join(os.tmpdir(), 'agenv-probe-'));
  const scratchEnv = { ...env, HOME: scratch, USERPROFILE: scratch, APPDATA: path.join(scratch, 'Roaming'), LOCALAPPDATA: path.join(scratch, 'Local'), XDG_CONFIG_HOME: path.join(scratch, 'config'), XDG_CACHE_HOME: path.join(scratch, 'cache'), XDG_DATA_HOME: path.join(scratch, 'data'), XDG_STATE_HOME: path.join(scratch, 'state') };
  try { return await fn(scratchEnv); } finally { rmSync(scratch, { recursive: true, force: true }); }
}

// Portable tokens stay data: the same mapping common.ps1's Expand-Token applies, with every
// value supplied by the caller rather than read from this process.
export function expandTokens(text, { home, cliProxyApiHome, windows = process.platform === 'win32' }) {
  let out = text.replaceAll('{HOME}', home);
  if (out.includes('{CLI_PROXY_API_HOME}')) {
    if (!cliProxyApiHome) throw new RuntimeError('token-unresolved', '{CLI_PROXY_API_HOME} has no value');
    out = out.replaceAll('{CLI_PROXY_API_HOME}', cliProxyApiHome);
  }
  return windows ? out.replaceAll('/', '\\') : out;
}

function killTree(child) {
  if (process.platform === 'win32') {
    const taskkill = path.join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'taskkill.exe');
    spawn(taskkill, ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' }).on('error', () => child.kill('SIGKILL'));
    return;
  }
  // A descendant may have left the process group with setsid, so the tree is read from the
  // parent links ps reports and every member is killed before the group.
  const kill = (pid, sig) => { try { process.kill(pid, sig); } catch {} };
  try {
    const table = execFileSync('/bin/ps', ['-A', '-o', 'pid=,ppid='], { encoding: 'utf8' }).trim().split('\n').map((l) => l.trim().split(/\s+/).map(Number));
    const tree = [child.pid];
    for (let i = 0; i < tree.length; i++) for (const [pid, ppid] of table) if (ppid === tree[i]) tree.push(pid);
    for (const pid of tree.reverse()) kill(pid, 'SIGKILL');
  } catch {}
  kill(-child.pid, 'SIGKILL');
  child.kill('SIGKILL');
}

function capture(limit) {
  const hash = createHash('sha256');
  const chunks = [];
  let bytes = 0;
  return {
    add(chunk) {
      hash.update(chunk);
      if (bytes < limit) chunks.push(chunk.subarray(0, limit - bytes));
      bytes += chunk.length;
    },
    done() {
      return { bytes, sha256: hash.digest('hex'), truncated: bytes > limit, text: Buffer.concat(chunks).toString('utf8') };
    },
  };
}

// How long a program's output may keep arriving after it exits before its pipes are closed.
const EXIT_GRACE_MS = 3_000;

// A Windows app execution alias (WindowsApps\winget.exe) answers stat with EACCES and so looks
// absent to existsSync while starting normally; the link itself shows it is there.
function present(file) {
  if (existsSync(file)) return true;
  try { return !lstatSync(file).isDirectory(); } catch { return false; }
}

export function run({ executable, args = [], cwd, env = process.env, timeoutMs = 60_000, maxOutputBytes = 16 << 20, parse } = {}) {
  if (typeof executable !== 'string' || !path.isAbsolute(executable)) throw new RuntimeError('executable-relative', 'executable must be an absolute path: ' + executable);
  if (!Array.isArray(args) || args.some((a) => typeof a !== 'string')) throw new RuntimeError('args-invalid', 'arguments must be an array of strings');
  if (/\.(cmd|bat)$/i.test(executable)) throw new RuntimeError('shell-required', 'a batch file needs cmd.exe to interpret it; start an executable instead: ' + executable);
  if (!Number.isInteger(timeoutMs) || timeoutMs <= 0) throw new RuntimeError('timeout-invalid', 'timeoutMs must be a positive integer');
  const record = { executable, args: [...args], cwd: cwd ?? null, start: new Date().toISOString() };
  if (!present(executable)) {
    return Promise.resolve({ ...record, end: record.start, exit: null, signal: null, timedOut: false, error: 'ENOENT', status: 'failed', stdout: capture(0).done(), stderr: capture(0).done() });
  }
  return new Promise((resolve) => {
    const out = capture(maxOutputBytes);
    const err = capture(maxOutputBytes);
    let timedOut = false;
    let spawnError = null;
    let outputHeldOpen = false;
    let afterExit = null;
    const child = spawn(executable, args, { cwd, env, shell: false, windowsHide: true, detached: process.platform !== 'win32', stdio: ['ignore', 'pipe', 'pipe'] });
    const timer = setTimeout(() => { timedOut = true; killTree(child); }, timeoutMs);
    child.stdout.on('data', (c) => out.add(c));
    child.stderr.on('data', (c) => err.add(c));
    child.on('error', (e) => { spawnError = e.code ?? e.message; });
    // close waits for every process holding the output pipes, and a program can exit while one it
    // started keeps them (an installer leaving a helper running); once the program has exited its
    // pipes get EXIT_GRACE_MS to drain, then they are closed and the run reports what it read.
    child.on('exit', () => {
      afterExit = setTimeout(() => { outputHeldOpen = true; child.stdout.destroy(); child.stderr.destroy(); }, EXIT_GRACE_MS);
    });
    // close fires after the process exits and both streams end, so the hashes cover every byte.
    child.on('close', (exit, signal) => {
      clearTimeout(timer);
      clearTimeout(afterExit);
      const stdout = out.done();
      const stderr = err.done();
      let status = !spawnError && !timedOut && exit === 0 ? 'satisfied' : 'failed';
      let parsed;
      let error = spawnError ?? (timedOut ? 'timeout' : null);
      if (status === 'satisfied' && parse === 'json') {
        try { parsed = JSON.parse(stdout.text); } catch { status = 'failed'; error = 'invalid-output'; }
      }
      resolve({ ...record, end: new Date().toISOString(), exit, signal, timedOut, error, status, stdout, stderr, ...(outputHeldOpen ? { outputHeldOpen } : {}), ...(parse === 'json' && status === 'satisfied' ? { parsed } : {}) });
    });
  });
}
