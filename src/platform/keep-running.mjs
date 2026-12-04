// The programs a person keeps running across reboots: the profile's keepRunning list. Each entry
// names a program by id and either the command that starts it, which agenv registers on Windows as
// the hidden current-user logon task agenv-<id> with the failure-restart policy and battery
// settings of the product manifest's tasks.cliProxyApi, or the owner that already keeps it running
// (a Windows service, the program's own task), which agenv only checks. An optional health
// command exits 0 while the program answers. A task this list registered carries MARK and the id
// in its description, so a load unregisters one whose entry left the profile and a save captures
// one the profile lacks, and no other scheduled task is ever read as an entry.
// This module is pure: it renders and compares; src/lists.mjs reads the machine through a host
// (realHost below) and plans the load, the save and the check.
import { copyFileSync, existsSync, mkdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { logonTaskXml, ownedName, PREFIX } from './startup.mjs';

export const KEY = 'keepRunning';
export const MARK = 'agenv keepRunning ';
const APP = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const PRODUCT = JSON.parse(readFileSync(path.join(APP, 'manifest.json'), 'utf8'));
// One policy for every program agenv keeps running: the CPA task's.
export const POLICY = (({ restartCount, restartInterval, runOnBattery, executionTimeLimit }) => ({ restartCount, restartInterval, runOnBattery, executionTimeLimit }))(PRODUCT.tasks.cliProxyApi);
export const WSCRIPT = 'C:\\Windows\\System32\\wscript.exe';
// The product's hidden launcher and where it is installed, so the task names a file no update moves.
export const LAUNCHER_SOURCE = path.join(APP, PRODUCT.tasks.keepRunning.launcherSource);
export const launcherPath = (home) => PRODUCT.tasks.keepRunning.launcher.replace('{HOME}', home).replaceAll('/', '\\');

const isAbsolute = (s) => /^[A-Za-z]:[\\/]/.test(s) || s.startsWith('/') || s.startsWith('\\\\');
const isBare = (s) => /^[A-Za-z0-9._-]+$/.test(s);

function expand(argv, { home, windows }) {
  return argv.map((a) => {
    const s = String(a).replaceAll('{HOME}', home);
    return windows && s !== String(a) ? s.replaceAll('/', '\\') : s;
  });
}

// One entry as load reads it, or { id, error } when the profile wrote it wrong. A command's program
// is a bare name (resolved to its absolute path when the task is written, so a logon PATH never
// decides it), an absolute path or a {HOME} path; a relative path is refused.
export function readEntry(raw, { home, platform }) {
  const windows = platform === 'win32';
  const id = String(raw?.id ?? '');
  try { ownedName(id); } catch (e) { return { id, error: e.message }; }
  const argvOf = (field) => {
    const v = raw[field];
    if (v === undefined || v === null) return null;
    if (!Array.isArray(v) || !v.length || v.some((a) => typeof a !== 'string' || !a)) throw new Error(field + ' is a list of words, the program first');
    const out = expand(v, { home, windows });
    if (!isBare(out[0]) && !isAbsolute(out[0])) throw new Error(field + ' names its program by a bare name, an absolute path or a {HOME} path, not ' + v[0]);
    return out;
  };
  try {
    const ownedBy = raw.ownedBy ? String(raw.ownedBy) : null;
    const start = argvOf('start');
    const health = argvOf('health');
    // The launcher receives the command as wscript arguments, which cannot carry a double quote.
    if (start?.some((w) => w.includes('"'))) throw new Error('start cannot hold a double quote; the hidden launcher cannot pass one on');
    if (!ownedBy && !start) throw new Error('an entry agenv registers names its start command');
    if (ownedBy && start) throw new Error('an entry its own service keeps running (ownedBy) has no start command for agenv to register');
    const replaces = [].concat(raw.replaces ?? []).map(String);
    if (replaces.some((n) => n.toLowerCase().startsWith(PREFIX))) throw new Error('replaces names a task agenv did not register; agenv- tasks follow the list itself');
    return { id, name: ownedName(id), start, health, ownedBy, replaces };
  } catch (e) { return { id, error: id + ': ' + e.message }; }
}

// Windows command-line quoting (the rules CommandLineToArgvW reverses), and its reverse.
export function quoteArg(a) {
  if (a && !/[\s"]/.test(a)) return a;
  let out = '"';
  let slashes = 0;
  for (const c of a) {
    if (c === '\\') { slashes++; continue; }
    if (c === '"') { out += '\\'.repeat(slashes * 2 + 1) + '"'; slashes = 0; continue; }
    out += '\\'.repeat(slashes) + c;
    slashes = 0;
  }
  return out + '\\'.repeat(slashes * 2) + '"';
}
export const commandLine = (argv) => argv.map(quoteArg).join(' ');

export function splitCommandLine(s) {
  const out = [];
  let cur = '';
  let quoted = false;
  let any = false;
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (c === '\\') {
      let n = 0;
      while (s[i] === '\\') { n++; i++; }
      if (s[i] === '"') { cur += '\\'.repeat(Math.floor(n / 2)); if (n % 2) { cur += '"'; } else { quoted = !quoted; } any = true; }
      else { cur += '\\'.repeat(n); i--; any = true; }
      continue;
    }
    if (c === '"') { quoted = !quoted; any = true; continue; }
    if (!quoted && /\s/.test(c)) { if (any) out.push(cur); cur = ''; any = false; continue; }
    cur += c;
    any = true;
  }
  if (any) out.push(cur);
  return out;
}

// An ISO 8601 duration of hours, minutes and seconds (PT1M) in seconds.
export function seconds(iso) {
  const m = String(iso).match(/^PT(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?$/);
  if (!m || iso === 'PT') throw new Error('not a PT duration: ' + iso);
  return Number(m[1] ?? 0) * 3600 + Number(m[2] ?? 0) * 60 + Number(m[3] ?? 0);
}

// The task an entry should be, once its program is resolved to an absolute path: wscript runs the
// installed launcher with the restart count and interval, which starts the program with no window
// and starts it again after each exit other than 0. Task Scheduler restarts only a task that failed
// to start, so the task keeps the same policy for that case.
export function desiredTask(entry, program, launcher) {
  return {
    name: entry.name,
    description: MARK + entry.id,
    execute: WSCRIPT,
    arguments: '//B //NoLogo ' + commandLine([launcher, String(POLICY.restartCount), String(seconds(POLICY.restartInterval)), program, ...entry.start.slice(1)]),
    hidden: true,
    logon: true,
    restartCount: POLICY.restartCount,
    restartInterval: POLICY.restartInterval,
    runOnBattery: POLICY.runOnBattery,
    executionTimeLimit: POLICY.executionTimeLimit,
  };
}

export function taskXml(want, user) {
  return logonTaskXml({ name: want.name, user, description: want.description, command: want.execute, args: want.arguments, restart: { count: want.restartCount, interval: want.restartInterval }, runOnBattery: want.runOnBattery, executionTimeLimit: want.executionTimeLimit });
}

// What differs between a registered task (as the host reads it) and the one wanted; empty when the
// registration already matches, so load leaves it alone.
export function taskDifferences(have, want) {
  if (!have) return ['not registered'];
  const out = [];
  const eq = (a, b) => String(a ?? '').toLowerCase() === String(b ?? '').toLowerCase();
  if (have.actions !== 1 || !eq(have.execute, want.execute) || have.arguments !== want.arguments) out.push('action ' + have.execute + ' ' + have.arguments);
  if (have.description !== want.description) out.push('description');
  if (!have.hidden) out.push('not hidden');
  if (!have.logon) out.push('no logon trigger');
  if (Number(have.restartCount) !== want.restartCount || have.restartInterval !== want.restartInterval) out.push('restart ' + have.restartCount + '/' + have.restartInterval);
  if (Boolean(have.runOnBattery) !== want.runOnBattery || Boolean(have.stopOnBattery) === want.runOnBattery) out.push('battery settings');
  if (have.executionTimeLimit !== want.executionTimeLimit) out.push('time limit ' + have.executionTimeLimit);
  return out;
}

export const markedId = (task) => (typeof task?.description === 'string' && task.description.startsWith(MARK) && task.name === PREFIX + task.description.slice(MARK.length) ? task.description.slice(MARK.length) : null);

// The registered tasks whose entry left the profile, or now names another owner (ownedBy): only
// tasks this list registered.
export function orphans(tasks, entries) {
  const want = new Set(entries.filter((e) => !e.ownedBy).map((e) => e.id));
  return tasks.filter((t) => markedId(t) && !want.has(markedId(t)));
}

// A path under home as the profile writes it.
function portable(word, home) {
  const h = home.replace(/[\\/]+$/, '');
  if (word.toLowerCase().startsWith(h.toLowerCase()) && /^([\\/]|$)/.test(word.slice(h.length))) return '{HOME}' + word.slice(h.length).replaceAll('\\', '/');
  return word;
}

export function startOf(task, home) {
  const argv = splitCommandLine(String(task.arguments ?? ''));
  if (argv[0] !== '//B' || argv[1] !== '//NoLogo' || argv.length < 6) return null;
  return argv.slice(5).map((w) => portable(w, home));
}

// Save: the declared entries stay as written, and each task this list registered that the profile
// does not name joins it with the command its task runs. No other scheduled task becomes an entry.
export function capture({ declared, tasks, home }) {
  const have = new Set(declared.map((e) => e?.id));
  const added = [];
  for (const t of tasks) {
    const id = markedId(t);
    const start = id && !have.has(id) ? startOf(t, home) : null;
    if (start) { added.push({ id, start }); have.add(id); }
  }
  return [...declared, ...added.sort((a, b) => a.id.localeCompare(b.id))];
}

// The machine as the list reads it, through Task Scheduler, schtasks and the entry's own programs.
// exec(argv, opts) runs a command the way src/lists.mjs does, locate(command) finds a program's
// absolute path, run(executable, args) starts one directly.
const SCHTASKS = 'C:\\Windows\\System32\\schtasks.exe';
const POWERSHELL = 'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe';
const LIST_SCRIPT = [
  "$ErrorActionPreference = 'SilentlyContinue'",
  "@(Get-ScheduledTask -TaskPath '\\' | Where-Object { $_.TaskName -like 'agenv-*' -or $names -contains $_.TaskName } | ForEach-Object {",
  "  $a = @($_.Actions); $s = $_.Settings",
  "  [pscustomobject]@{ name = $_.TaskName; description = [string]$_.Description; actions = $a.Count; execute = [string]$a[0].Execute; arguments = [string]$a[0].Arguments;",
  "    hidden = [bool]$s.Hidden; restartCount = [int]$s.RestartCount; restartInterval = [string]$s.RestartInterval; runOnBattery = -not $s.DisallowStartIfOnBatteries;",
  "    stopOnBattery = [bool]$s.StopIfGoingOnBatteries; executionTimeLimit = [string]$s.ExecutionTimeLimit; state = [string]$_.State;",
  "    logon = @($_.Triggers | Where-Object { $_.CimClass.CimClassName -eq 'MSFT_TaskLogonTrigger' }).Count -gt 0 } }) | ConvertTo-Json -Compress -Depth 3",
].join('\n');

export function realHost(ctx, { exec, locate, run, writeTemp }) {
  const env = ctx.env ?? process.env;
  return {
    user: env.USERDOMAIN && env.USERNAME ? env.USERDOMAIN + '\\' + env.USERNAME : null,
    async tasks(names = []) {
      const script = '$names = @(' + names.map((n) => "'" + n.replaceAll("'", "''") + "'").join(',') + ')\n' + LIST_SCRIPT;
      const r = await run({ executable: POWERSHELL, args: ['-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(script, 'utf16le').toString('base64')], env, timeoutMs: 60_000 });
      if (r.status !== 'satisfied') throw new Error('Task Scheduler could not be read: ' + (r.stderr.text || r.stdout.text || r.error).trim().slice(-300));
      const text = r.stdout.text.trim();
      return text ? [].concat(JSON.parse(text)) : [];
    },
    async resolve(command) {
      if (isAbsolute(command)) return command;
      const at = await locate(command);
      return at?.file ?? null;
    },
    async register(name, bytes) {
      const file = writeTemp(name + '.xml', bytes);
      return schtasks(['/Create', '/TN', name, '/XML', file, '/F']);
    },
    // The installed launcher is current when its bytes equal the product's.
    launcher(home) {
      const dest = launcherPath(home);
      return { path: dest, current: existsSync(dest) && readFileSync(dest).equals(readFileSync(LAUNCHER_SOURCE)) };
    },
    installLauncher(home) {
      const dest = launcherPath(home);
      mkdirSync(path.dirname(dest), { recursive: true });
      copyFileSync(LAUNCHER_SOURCE, dest);
      return { ok: true };
    },
    start: (name) => schtasks(['/Run', '/TN', name]),
    stop: (name) => schtasks(['/End', '/TN', name]),
    unregister: (name) => schtasks(['/Delete', '/TN', name, '/F']),
    // A bare program is found the way a new terminal finds it; an absolute one runs as named.
    async health(argv) {
      if (isAbsolute(argv[0])) {
        const batch = /\.(cmd|bat)$/i.test(argv[0]);
        const r = await run({ executable: batch ? env.ComSpec ?? 'C:\\Windows\\System32\\cmd.exe' : argv[0], args: batch ? ['/d', '/c', commandLine(argv)] : argv.slice(1), env, timeoutMs: 30_000 });
        return { ok: r.status === 'satisfied' && r.exit === 0, reason: r.status === 'satisfied' ? null : 'exited ' + (r.exit ?? r.error) + ': ' + (r.stderr.text || r.stdout.text).trim().slice(-300) };
      }
      const r = await exec(argv, { fresh: true, timeoutMs: 30_000 });
      return { ok: r.status === 'satisfied' && r.exit === 0, reason: r.reason ?? null };
    },
  };
  async function schtasks(args) {
    const r = await run({ executable: SCHTASKS, args, env, timeoutMs: 60_000 });
    return r.status === 'satisfied' ? { ok: true } : { ok: false, reason: 'schtasks ' + args.slice(0, 3).join(' ') + ' exited ' + (r.exit ?? r.error) + ': ' + (r.stderr.text || r.stdout.text).trim().slice(-300) };
  }
}
