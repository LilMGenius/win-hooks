import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { CLI } from '../../adapters/win-hooks/adapter.mjs';
import { EXIT } from '../exit-codes.mjs';
import { isOwnHome, realHome, underTemp } from '../platform/own-user.mjs';
import { commands, definition, layout, shimText, windowsTaskAction } from '../platform/startup.mjs';

const payload = dirname(dirname(CLI));
const statusLog = (home) => join(home, '.codex', 'win-hooks', 'root-watch.log');

function collect(dir, parents = []) {
  return readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name)).flatMap((entry) => {
    const file = join(dir, entry.name);
    const name = [...parents, entry.name];
    if (entry.isDirectory()) return collect(file, name);
    if (entry.isFile()) return [[name.join('/'), readFileSync(file)]];
    throw new Error('unexpected entry in win-hooks code: ' + file);
  });
}

function prepareVersion(paths, node) {
  const files = ['bin', 'hooks', 'src'].flatMap((name) => collect(join(payload, name), [name]));
  const app = '@echo off\r\nsetlocal DisableDelayedExpansion\r\nset "HOME=%USERPROFILE%"\r\n"'
    + node.replaceAll('%', '%%') + '" "%~dp0bin\\win-hooks.mjs" watch\r\n';
  files.push([paths.executable, Buffer.from(app)]);
  const ids = files.map(([name, bytes]) => [name, createHash('sha256').update(bytes).digest('hex')]);
  const revision = createHash('sha256').update(JSON.stringify(ids)).digest('hex');
  const target = join(paths.versionsDir, revision);
  if (existsSync(target)) {
    for (const [name, bytes] of files) {
      if (!readFileSync(join(target, name)).equals(bytes)) throw new Error('installed watcher file differs: ' + name);
    }
    return revision;
  }
  mkdirSync(paths.versionsDir, { recursive: true });
  const stage = mkdtempSync(join(paths.versionsDir, '.install-'));
  try {
    for (const [name, bytes] of files) {
      const file = join(stage, name);
      mkdirSync(dirname(file), { recursive: true });
      writeFileSync(file, bytes);
    }
    renameSync(stage, target);
  } finally {
    rmSync(stage, { recursive: true, force: true });
  }
  return revision;
}

function run([file, ...args]) {
  const result = spawnSync(file, args, { windowsHide: true, timeout: 10_000 });
  if (result.error) throw result.error;
  const decode = (bytes) => (bytes.includes(0) ? bytes.toString('utf16le') : bytes.toString('utf8')).trim();
  return { code: result.status, out: decode(result.stdout), err: decode(result.stderr) };
}

function requireSuccess(command) {
  const { code, out, err } = run(command);
  if (code !== 0) throw new Error(command.slice(0, 2).join(' ') + ' failed: ' + (err || out || code));
  return out;
}

function readText(file) {
  try { return readFileSync(file, 'utf8'); } catch (error) { if (error.code !== 'ENOENT') throw error; }
  return '';
}

function readWindowsState(script) {
  const exe = join(process.env.SystemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  const prefix = "$ErrorActionPreference = 'Stop'; [Console]::OutputEncoding = [Text.UTF8Encoding]::new($false); ";
  const result = requireSuccess([exe, '-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(prefix + script, 'utf16le').toString('base64')]);
  return result ? JSON.parse(result) : null;
}

function readTask(name) {
  // Query the task folder so a missing task and a scheduler error are distinct.
  return readWindowsState("$task = Get-ScheduledTask -TaskPath '\\' | Where-Object TaskName -eq '" + name + "'; "
    + "if ($null -eq $task) { exit 0 }; $p = $task.Principal; $sid = $p.UserId; "
    + "if ($sid -notmatch '^S-1-') { $sid = ([Security.Principal.NTAccount] $sid).Translate([Security.Principal.SecurityIdentifier]).Value }; "
    + "[pscustomobject]@{sid=$sid; logon=$p.LogonType.ToString(); runLevel=[int]$p.RunLevel; running=$task.State -eq 'Running'; "
    + "actions=@($task.Actions | ForEach-Object { @{execute=$_.Execute; arguments=$_.Arguments} })} | ConvertTo-Json -Depth 4 -Compress");
}

function watcherProcesses(paths) {
  const rows = readWindowsState("$watchers = @(Get-CimInstance Win32_Process -Filter \"Name = 'node.exe'\" "
    + "| Where-Object { $_.CommandLine -like '*\\bin\\win-hooks.mjs* watch*' } "
    + "| Select-Object ProcessId, CommandLine); ConvertTo-Json -InputObject $watchers -Compress");
  return rows.flatMap(({ ProcessId, CommandLine }) => {
    const script = CommandLine.match(/\s+"([^"]+\\bin\\win-hooks\.mjs)"\s+watch\s*$/i)?.[1];
    const revision = script && relative(paths.versionsDir, script).match(/^([0-9a-f]{64})\\bin\\win-hooks\.mjs$/i)?.[1];
    return revision ? [{ pid: ProcessId, revision }] : [];
  });
}

function stopWatchers(watchers) {
  // schtasks /End may leave the Node child of the headless console alive.
  // Only terminate a watcher whose command names our installed version tree.
  for (const { pid } of watchers) {
    try { process.kill(pid); } catch (error) { if (error.code !== 'ESRCH') throw error; }
  }
}

function point(paths, revision) {
  if (!revision) { rmSync(paths.pointer, { force: true }); return; }
  const pending = paths.pointer + '.' + process.pid;
  writeFileSync(pending, revision + '\r\n');
  try { renameSync(pending, paths.pointer); } finally { rmSync(pending, { force: true }); }
}

function readiness(home) {
  return readText(statusLog(home)).split('\n').findLast((line) => /\tpid=\d+\tstate=watching\b/.test(line));
}

const receiptPid = (receipt) => Number(receipt?.match(/\tpid=(\d+)\t/)?.[1]);

async function startWatcher(scheduler, paths, home, revision, oldReceipt) {
  requireSuccess(scheduler.start);
  // A real repair scan can include the Windows process table and copying the
  // installed bundles. Wait for the watcher, not just schtasks accepting /Run.
  const deadline = Date.now() + 20_000;
  do {
    const receipt = readiness(home);
    if (receipt && receipt !== oldReceipt) {
      const watchers = watcherProcesses(paths);
      if (watchers.length === 1 && watchers[0].pid === receiptPid(receipt) && watchers[0].revision === revision) return;
    }
    await delay(100);
  } while (Date.now() < deadline);
  throw new Error('the watcher did not record a successful first scan');
}

export async function installWatch(node) {
  if (process.platform !== 'win32') return { exitCode: EXIT.ok, text: 'win-hooks: plugin root watch is for Windows.' };
  try {
    const home = realHome();
    if (!isOwnHome(process.env.HOME || process.env.USERPROFILE) || underTemp(home) || underTemp(node)) {
      throw new Error('run the installer directly from your Windows account with a permanent Node install');
    }
    const { tasks } = JSON.parse(readFileSync(new URL('../../manifest.json', import.meta.url), 'utf8'));
    const name = tasks.winHooksWatch.taskName;
    const whoami = join(process.env.SystemRoot, 'System32', 'whoami.exe');
    const user = requireSuccess([whoami, '/user', '/fo', 'csv', '/nh']).match(/S-1-(?:\d+-)*\d+/)?.[0];
    if (!user) throw new Error('could not resolve the Windows account SID');
    const paths = layout({ root: join(home, '.local', 'share', 'show-me-the-env', 'win-hooks-watch'), name, platform: 'win32' });
    const scheduler = commands('win32', { name, file: paths.definitionFile });
    const existing = readTask(name);
    const action = windowsTaskAction(paths.shim);
    if (existing && (existing.sid !== user || existing.logon !== 'Interactive' || existing.runLevel !== 0
      || existing.actions.length !== 1 || existing.actions[0].execute !== action.execute
      || existing.actions[0].arguments !== action.arguments)) {
      throw new Error('the existing task does not run the scheduled watcher for this account: ' + name);
    }
    const previous = readText(paths.pointer).trim();
    const revision = prepareVersion(paths, node);
    const shim = shimText('win32', paths, name);
    if (readText(paths.shim) !== shim) writeFileSync(paths.shim, shim);
    if (!existing) {
      writeFileSync(paths.definitionFile, definition('win32', { name, shim: paths.shim, user, restart: true }).bytes);
      requireSuccess(scheduler.register);
    }
    const last = readiness(home);
    const watchers = watcherProcesses(paths);
    const current = watchers.find((w) => w.revision === revision && w.pid === receiptPid(last));
    if (previous === revision && existing?.running && current) {
      stopWatchers(watchers.filter((w) => w.pid !== current.pid));
      return { exitCode: EXIT.ok, text: 'win-hooks: ' + name + ' is already watching\nCodex observer log: ' + statusLog(home) };
    }
    let stopped = false;
    try {
      if (previous !== revision) point(paths, revision);
      if (existing?.running) { requireSuccess(scheduler.stop); stopped = true; }
      stopWatchers(watcherProcesses(paths));
      await startWatcher(scheduler, paths, home, revision, last);
    } catch (error) {
      try {
        if (readTask(name)?.running) requireSuccess(scheduler.stop);
        stopWatchers(watcherProcesses(paths));
        if (!existing) requireSuccess(scheduler.unregister);
        if (previous !== revision) point(paths, previous);
        if (stopped && previous) {
          await startWatcher(scheduler, paths, home, previous, readiness(home));
        }
      } catch (rollback) { throw new Error(error.message + '; restoring the old watcher failed: ' + rollback.message); }
      throw error;
    }
    return { exitCode: EXIT.ok, text: 'win-hooks: ' + name + ' is watching\nCodex observer log: ' + statusLog(home) };
  } catch (error) {
    return { exitCode: EXIT.failure, text: 'win-hooks: watcher installation failed - ' + error.message };
  }
}
