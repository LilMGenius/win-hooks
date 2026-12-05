// The one place agenv touches the filesystem roots and starts processes.
// Two roots are kept apart: the application root holds what the package ships, the data root
// holds one person's profile. Both are explicit absolute paths; nothing is guessed from the
// working directory or the home directory, so where a command runs never changes what it reads.
// Processes start from an absolute executable and an argument array with no shell, hidden on
// Windows, bounded by a deadline that ends the whole process tree, and are reported only after
// both output streams close.
import { execFileSync, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';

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
  // Windows finds the local application data folder through USERPROFILE and reports none while
  // that folder is missing; Windows PowerShell then writes its module analysis cache relative to its
  // working folder, the caller's, so the scratch home holds the folders its variables name.
  const appData = path.join(scratch, 'AppData');
  const scratchEnv = { ...env, HOME: scratch, USERPROFILE: scratch, APPDATA: path.join(appData, 'Roaming'), LOCALAPPDATA: path.join(appData, 'Local'), XDG_CONFIG_HOME: path.join(scratch, 'config'), XDG_CACHE_HOME: path.join(scratch, 'cache'), XDG_DATA_HOME: path.join(scratch, 'data'), XDG_STATE_HOME: path.join(scratch, 'state') };
  try {
    for (const dir of [scratchEnv.APPDATA, scratchEnv.LOCALAPPDATA]) mkdirSync(dir, { recursive: true });
    return await fn(scratchEnv);
  } finally { rmSync(scratch, { recursive: true, force: true }); }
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

// Ends a process and every descendant, including ones still being started while it runs, and
// resolves only when none is left (measured 2026-11-04: under full CPU load a detached grandchild
// outlived a single taskkill /T, and the run reported before it was gone).
// Windows: the root is ended the moment the deadline fires, so the tree stops growing then; the
// sweep that reads the rest takes seconds to start on a loaded machine, and a root left running
// meanwhile kept starting children (measured 2026-11-06 on two cores: 14 to 56 s from deadline to
// the sweep's first read, the tree grown to 217 processes, the run past 60 s). Windows keeps a dead
// parent's id as its children's ParentProcessId, so the sweep still finds them through it, and
// re-reads and ends until a pass finds nothing alive. Each member is known by id and creation time,
// and an ended parent can only have started children before it ended, so an id reused by an
// unrelated process is never taken for a member or for a member's parent.
// POSIX stops each member first and re-reads until the tree stops growing. Linux checks every
// thread before walking again; other POSIX systems also signal the discovered process groups.
const KILL_TREE_PS = [
  'param([int]$Root, [long]$SinceFileTime, [long]$RootEndFileTime)',
  '$after = [DateTime]::FromFileTimeUtc($SinceFileTime).Ticks',
  // A creation time and an end time come from clocks of different grain, so an end bounds the
  // children it allows one second late.
  '$slack = [TimeSpan]::FromSeconds(1).Ticks',
  '$rootEnd = [DateTime]::FromFileTimeUtc($RootEndFileTime).Ticks + $slack',
  '$members = @{}; $byId = @{}; $quiet = 0',
  'for ($pass = 0; $pass -lt 100; $pass++) {',
  '  $all = @(Get-CimInstance Win32_Process -Property ProcessId,ParentProcessId,CreationDate | ForEach-Object { if (-not $_.CreationDate) { return }; $t = $_.CreationDate.ToUniversalTime().Ticks; if ($_.ProcessId -ne $PID -and $t -ge $after) { [pscustomobject]@{ Id = [int]$_.ProcessId; Parent = [int]$_.ParentProcessId; Born = $t } } })',
  '  $readAt = [DateTime]::UtcNow.Ticks + $slack',
  '  $present = @{}; foreach ($p in $all) { $present["$($p.Id)@$($p.Born)"] = $true }',
  // A member missing from this read ended before it, so every child it started is older than the read.
  '  foreach ($m in $members.Values) { if ($null -eq $m.Ended -and -not $present["$($m.Id)@$($m.Born)"]) { $m.Ended = $readAt } }',
  '  $grew = $false',
  '  do { $more = $false; foreach ($p in $all) {',
  '    $key = "$($p.Id)@$($p.Born)"; if ($members.ContainsKey($key)) { continue }',
  '    $ours = $p.Parent -eq $Root -and $p.Born -le $rootEnd',
  '    if (-not $ours -and $byId.ContainsKey($p.Parent)) { foreach ($q in $byId[$p.Parent]) { if ($q.Born -le $p.Born -and ($null -eq $q.Ended -or $p.Born -le $q.Ended)) { $ours = $true; break } } }',
  '    if (-not $ours) { continue }',
  '    $m = [pscustomobject]@{ Id = $p.Id; Born = $p.Born; Ended = $null }; $members[$key] = $m',
  '    if (-not $byId.ContainsKey($p.Id)) { $byId[$p.Id] = New-Object System.Collections.ArrayList }; [void]$byId[$p.Id].Add($m); $more = $true; $grew = $true',
  '  } } while ($more)',
  '  $alive = @($members.Values | Where-Object { $null -eq $_.Ended })',
  // The root is already ended, so a read with nothing alive and nothing new, twice in a row, is the
  // whole tree gone (each read is one snapshot of the process table).
  '  if (-not $alive.Count -and -not $grew) { $quiet++; if ($quiet -ge 2) { "gone $($members.Count)"; exit 0 }; Start-Sleep -Milliseconds 100; continue }',
  '  $quiet = 0',
  '  foreach ($m in $alive) { Stop-Process -Id $m.Id -Force -ErrorAction SilentlyContinue }',
  '  Start-Sleep -Milliseconds 100',
  '}',
  '"left"; exit 1',
].join('\n');

const finished = (exe, args, limitMs) => new Promise((resolve) => {
  const k = spawn(exe, args, { windowsHide: true, stdio: 'ignore' });
  const give = setTimeout(() => { k.kill('SIGKILL'); resolve(); }, limitMs);
  k.once('error', () => { clearTimeout(give); resolve(); });
  k.once('exit', () => { clearTimeout(give); resolve(); });
});

const fileTime = (ms) => BigInt(ms) * 10000n + 116444736000000000n;

async function killTreeWindows(child, startedAt) {
  child.kill('SIGKILL');
  const rootEnded = Date.now();
  const sys = path.join(process.env.SystemRoot ?? 'C:\\Windows', 'System32');
  const encoded = Buffer.from('& {\n' + KILL_TREE_PS + '\n} -Root ' + child.pid + ' -SinceFileTime ' + fileTime(startedAt - 2000) + ' -RootEndFileTime ' + fileTime(rootEnded), 'utf16le').toString('base64');
  await finished(path.join(sys, 'WindowsPowerShell', 'v1.0', 'powershell.exe'), ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', encoded], 60_000);
}

function killTreePosix(child) {
  const kill = (pid, sig) => { try { process.kill(pid, sig); return true; } catch { return false; } };
  if (existsSync('/proc/self/task')) return killTreeProc(child, kill);
  const pause = new Int32Array(new SharedArrayBuffer(4));
  const table = () => {
    try { return execFileSync('/bin/ps', ['-A', '-o', 'pid=,ppid=,pgid='], { windowsHide: true, encoding: 'utf8' }).trim().split('\n').map((l) => l.trim().split(/\s+/).map(Number)); } catch { return []; }
  };
  const tree = new Map([[child.pid, child.pid]]);
  kill(child.pid, 'SIGSTOP');
  // A fork already in flight when its parent stopped still completes, so the tree counts as read
  // only after three passes in a row, 30 ms apart, find nothing new.
  for (let pass = 0, quiet = 0; pass < 200 && quiet < 3; pass++) {
    let grew = false;
    for (const [pid, ppid, pgid] of table()) if (tree.has(ppid) && !tree.has(pid)) { tree.set(pid, pgid); kill(pid, 'SIGSTOP'); grew = true; }
    quiet = grew ? 0 : quiet + 1;
    if (!grew) Atomics.wait(pause, 0, 0, 30);
  }
  for (const [pid, pgid] of tree) { kill(pid, 'SIGKILL'); if (pgid > 1) kill(-pgid, 'SIGKILL'); }
  kill(-child.pid, 'SIGKILL');
  return Promise.resolve();
}

function procStat(dir) {
  try {
    const f = readFileSync(dir + '/stat', 'utf8').replace(/^.*\) /s, '').split(' ');
    return { state: f[0], parent: Number(f[1]), session: Number(f[3]), threads: Number(f[17]), start: f[19] };
  } catch { return null; }
}

async function killTreeProc(child, kill) {
  const stat = (pid) => procStat('/proc/' + pid);
  const dead = (s) => !s || (s.threads <= 1 && /^[ZX]$/.test(s.state));
  const stopped = (pid) => {
    const taskDir = '/proc/' + pid + '/task';
    // The leader can show T while another thread is still finishing a fork. Recheck the task
    // list too: a thread still stopping could have created a thread during the first read.
    try {
      const settled = new Set();
      for (const tid of readdirSync(taskDir)) {
        const s = procStat(taskDir + '/' + tid);
        if (!s) continue;
        if (!/^[TtZX]$/.test(s.state)) return false;
        settled.add(tid);
      }
      return readdirSync(taskDir).every((tid) => settled.has(tid));
    } catch { return false; }
  };
  const root = stat(child.pid);
  let next = dead(root) ? [] : [[child.pid, root]];
  const seen = new Map();
  const tree = new Map();
  const current = (pid, start) => {
    const s = stat(pid);
    return !dead(s) && s.start === start ? s : null;
  };
  let live;
  for (;;) {
    for (const [pid, s] of next) {
      seen.set(pid, s.start);
      if (current(pid, s.start) && kill(pid, 'SIGSTOP')) tree.set(pid, s.start);
    }
    while ([...tree].some(([pid, start]) => current(pid, start) && !stopped(pid))) await sleep(5);
    // Keep the stopped parents alive while the next generation is found. A reparented process
    // that stayed in a known session is still ours even if its original parent has already exited.
    live = new Map();
    const sessions = new Set([child.pid]);
    for (const [pid, start] of tree) {
      const s = current(pid, start);
      if (s) { live.set(pid, s); sessions.add(s.session); }
    }
    next = [];
    for (const name of readdirSync('/proc')) {
      if (!/^\d+$/.test(name)) continue;
      const pid = Number(name);
      const s = stat(pid);
      if (!dead(s) && seen.get(pid) !== s.start && (live.has(s.parent) || sessions.has(s.session))) next.push([pid, s]);
    }
    if (!next.length) break;
  }
  // Kill from the leaves up: killing a parent can make Linux send SIGHUP/SIGCONT to an orphaned
  // job group in its session. Those children must already have received SIGKILL.
  const ordered = new Set();
  for (let pid of live.keys()) {
    const branch = [];
    while (live.has(pid) && !ordered.has(pid)) { branch.push(pid); pid = live.get(pid).parent; }
    for (const member of branch.reverse()) ordered.add(member);
  }
  for (const pid of [...ordered].reverse()) if (current(pid, tree.get(pid))) kill(pid, 'SIGKILL');
  // SIGKILL is not proof of exit. A loaded machine can leave a killed process runnable for a
  // while, so wait until every tracked identity is gone or has no live threads left.
  while ([...tree].some(([pid, start]) => current(pid, start))) await sleep(10);
}

function killTree(child, startedAt) {
  return process.platform === 'win32' ? killTreeWindows(child, startedAt) : killTreePosix(child);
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

export function run({ executable, args = [], cwd, env = process.env, timeoutMs = 60_000, maxOutputBytes = 16 << 20, parse, input, onData } = {}) {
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
    let treeGone = null;
    const startedAt = Date.now();
    const child = spawn(executable, args, { cwd, env, shell: false, windowsHide: true, detached: process.platform !== 'win32', stdio: [input === undefined ? 'ignore' : 'pipe', 'pipe', 'pipe'] });
    // input is written to the program's standard input and closed; a program that stops reading early is not an error of ours.
    if (input !== undefined) {
      child.stdin.on('error', () => {});
      child.stdin.end(input);
    }
    const timer = setTimeout(() => { timedOut = true; treeGone = killTree(child, startedAt); }, timeoutMs);
    // onData sees each chunk as it arrives, for a caller that shows a long run's output while it happens.
    child.stdout.on('data', (c) => { out.add(c); onData?.(c, 'stdout'); });
    child.stderr.on('data', (c) => { err.add(c); onData?.(c, 'stderr'); });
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
      // A run past its deadline reports only once its whole tree is gone.
      Promise.resolve(treeGone).then(() => resolve({ ...record, end: new Date().toISOString(), exit, signal, timedOut, error, status, stdout, stderr, ...(outputHeldOpen ? { outputHeldOpen } : {}), ...(parse === 'json' && status === 'satisfied' ? { parsed } : {}) }));
    });
  });
}
