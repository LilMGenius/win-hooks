// Read-only checks that name a machine fault before an operation trips over it: an installer
// left running after its launcher died, which holds the Windows Installer transaction and makes
// every .msi fail, and a commit-signing setup that cannot sign right now.
import path from 'node:path';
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
