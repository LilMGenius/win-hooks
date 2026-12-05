import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { CLI } from '../../adapters/win-hooks/adapter.mjs';
import { EXIT } from '../exit-codes.mjs';
import { isOwnHome, realHome, underTemp } from '../platform/own-user.mjs';
import { commands, definition, layout, shimText } from '../platform/startup.mjs';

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

export function installWatch(node) {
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
    const existing = run(scheduler.query);
    const taskExists = existing.code === 0;
    if (taskExists && !existing.out.includes('<UserId>' + user + '</UserId>')) {
      throw new Error('the scheduled task belongs to another Windows account: ' + name);
    }
    const previous = readText(paths.pointer).trim();
    const revision = prepareVersion(paths, node);
    const shim = shimText('win32', paths, name);
    if (readText(paths.shim) !== shim) writeFileSync(paths.shim, shim);
    if (!taskExists) {
      writeFileSync(paths.definitionFile, definition('win32', { name, shim: paths.shim, user, restart: true }).bytes);
      requireSuccess(scheduler.register);
    }
    if (previous !== revision) {
      if (taskExists) requireSuccess(scheduler.stop);
      const pending = paths.pointer + '.' + process.pid;
      writeFileSync(pending, revision + '\r\n');
      renameSync(pending, paths.pointer);
    }
    requireSuccess(scheduler.start);
    return { exitCode: EXIT.ok, text: 'win-hooks: requested start of ' + name + '\nCodex observer log: ' + statusLog(home) };
  } catch (error) {
    return { exitCode: EXIT.failure, text: 'win-hooks: watcher installation failed - ' + error.message };
  }
}
