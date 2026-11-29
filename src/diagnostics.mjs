// Read-only checks that name a machine fault before an operation trips over it: an installer
// left running after its launcher died, which holds the Windows Installer transaction and makes
// every .msi fail, and a commit-signing setup that cannot sign right now.
import { readdirSync, statSync } from 'node:fs';
import path from 'node:path';
import { whichAll } from './adapters.mjs';
import { probe, run } from './runtime.mjs';

const INSTALLERS = new Set(['updatersetup.exe', 'msiexec.exe', 'setup.exe', 'install.exe']);

// An installer whose parent process no longer exists is an orphan. The Windows Installer
// service itself (msiexec /V) is started by services.exe and is never one.
export function orphanedInstallers(processes) {
  const alive = new Set(processes.map((p) => p.pid));
  return processes
    .filter((p) => INSTALLERS.has(String(p.name).toLowerCase()) && !/\s\/V\b/i.test(p.commandLine ?? '') && !alive.has(p.parentPid))
    .map((p) => ({ pid: p.pid, name: p.name, parentPid: p.parentPid, path: p.path ?? null }));
}

export async function processTable({ platform = process.platform, env = process.env } = {}) {
  if (platform === 'win32') {
    const ps = path.join(env.SystemRoot ?? 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
    const r = await probe(env, (scratchEnv) => run({ executable: ps, args: ['-NoProfile', '-NonInteractive', '-Command', 'Get-CimInstance Win32_Process | Select-Object ProcessId,ParentProcessId,Name,ExecutablePath,CommandLine | ConvertTo-Json -Compress'], env: scratchEnv, timeoutMs: 30_000, parse: 'json' }));
    if (r.status !== 'satisfied') return { status: 'failed', error: r.error ?? 'exit ' + r.exit, processes: [] };
    const rows = Array.isArray(r.parsed) ? r.parsed : [r.parsed];
    return { status: 'satisfied', processes: rows.map((p) => ({ pid: p.ProcessId, parentPid: p.ParentProcessId, name: p.Name, path: p.ExecutablePath, commandLine: p.CommandLine })) };
  }
  const r = await run({ executable: '/bin/ps', args: ['-A', '-o', 'pid=,ppid=,comm='], timeoutMs: 30_000 });
  if (r.status !== 'satisfied') return { status: 'failed', error: r.error ?? 'exit ' + r.exit, processes: [] };
  const processes = r.stdout.text.split('\n').map((l) => l.trim().match(/^(\d+)\s+(\d+)\s+(.+)$/)).filter(Boolean).map((m) => ({ pid: Number(m[1]), parentPid: Number(m[2]), name: path.basename(m[3]), path: m[3] }));
  return { status: 'satisfied', processes };
}

// What a name lookup of agenv meets on PATH: folders named agenv that hold no agenv program (a leftover that makes the engine look installed
// while the name resolves to nothing), and whether the name resolves at all. The names a program may carry are the ones a shell tries.
const AGENV_PROGRAMS = new Set(['agenv', 'agenv.exe', 'agenv.cmd', 'agenv.bat', 'agenv.ps1']);

export async function agenvOnPath({ env = process.env, platform = process.platform } = {}) {
  const raw = env.PATH ?? env.Path ?? '';
  const hollow = [];
  for (const entry of raw.split(platform === 'win32' ? ';' : ':').filter(Boolean)) {
    if (path.basename(entry).toLowerCase() !== 'agenv') continue;
    try {
      if (statSync(entry).isDirectory() && !readdirSync(entry).some((n) => AGENV_PROGRAMS.has(n.toLowerCase()))) hollow.push(entry);
    } catch { /* a PATH entry that does not exist is harmless here */ }
  }
  return { hollow, resolves: (await whichAll('agenv', { env, platform })).length > 0 };
}

// Signing is required when git says so; it is available only when the configured key signs a
// test message now, without a prompt, so an expired passphrase cache shows up here and not as
// a later unsigned commit.
export async function signingCapability({ git, gpg, env = process.env, cwd }) {
  const get = async (key) => {
    const r = await run({ executable: git, args: ['config', '--get', key], env, cwd, timeoutMs: 15_000 });
    return r.exit === 0 ? r.stdout.text.trim() : null;
  };
  if ((await get('commit.gpgsign')) !== 'true') return { status: 'not-required' };
  const format = (await get('gpg.format')) ?? 'openpgp';
  if (format !== 'openpgp') return { status: 'unverified', reason: 'gpg.format ' + format + ' is not checked yet' };
  const key = await get('user.signingkey');
  if (!key) return { status: 'unavailable', reason: 'commit.gpgsign is true but user.signingkey is unset' };
  if (!gpg) return { status: 'unavailable', reason: 'gpg executable not found', key };
  // A detached signature over the gpg executable itself: a file that always exists, read only.
  const r = await run({ executable: gpg, args: ['--batch', '--pinentry-mode', 'error', '--local-user', key, '--detach-sign', '--armor', '--output', '-', gpg], env, timeoutMs: 15_000 });
  return r.status === 'satisfied' ? { status: 'available', key } : { status: 'unavailable', key, reason: (r.stderr.text.trim().split('\n').pop() || r.error || 'exit ' + r.exit).slice(0, 300) };
}
