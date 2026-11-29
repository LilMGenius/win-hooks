// How a run reaches the machine that takes the work: where its bare copy of the repository lives, how a commit is pushed there
// and how the runner half (runner-job.mjs) is started. A transport is plain data so a test can aim a run at a folder of its own.
import { existsSync } from 'node:fs';
import path from 'node:path';
import { whichAll } from '../adapters.mjs';
import { findGit, gitIn } from '../git.mjs';

const REMOTE_START = 'node --input-type=module -; exit $LASTEXITCODE';

// The ssh program to reach another machine with, or an error saying there is none: the one place that asks, for every command that needs it.
export async function sshProgram(env = process.env) {
  const ssh = await findSsh(await findGit(env), env);
  if (!ssh) throw new Error('No ssh program was found on this machine, and reaching another machine needs it.');
  return ssh;
}

// Git for Windows ships its own OpenSSH, which reads ~/.ssh/config as it is while the Windows client may refuse a config whose
// folder has inherited permissions, so the one beside git is preferred and any ssh on PATH is the fallback.
export async function findSsh(git, env = process.env) {
  const exec = await gitIn(git, undefined, ['--exec-path'], env);
  if (exec.ok) {
    const bundled = path.resolve(exec.out.trim(), '..', '..', '..', 'usr', 'bin', process.platform === 'win32' ? 'ssh.exe' : 'ssh');
    if (existsSync(bundled)) return bundled;
  }
  const [onPath] = await whichAll('ssh', { env });
  return onPath ?? null;
}

// Another machine reached over SSH: host is whatever the user's ssh config or the machine register names.
export function sshTransport({ host, root, repo, ssh }) {
  const slash = root.replaceAll('\\', '/').replace(/\/$/, '');
  return {
    label: host,
    remoteUrl: host + ':' + slash + '/' + repo + '.git',
    pushArgs: ['--receive-pack=git receive-pack'],
    pushEnv: { GIT_SSH_COMMAND: '"' + ssh.replaceAll('\\', '/') + '" -o BatchMode=yes' },
    command: { executable: ssh, args: ['-o', 'BatchMode=yes', host, REMOTE_START] },
  };
}

// Where a command reaches a machine: { root, ssh, transportFor(repo) } for this machine (host local, a folder here) or another over ssh.
export async function transportFactory({ host, root, env = process.env }) {
  if (host === 'local') {
    const resolved = path.resolve(root);
    return { root: resolved, ssh: null, transportFor: (repo) => localTransport({ root: resolved, repo }) };
  }
  const ssh = await sshProgram(env);
  return { root, ssh, transportFor: (repo) => sshTransport({ host, root, repo, ssh }) };
}

// A PowerShell run of a script, on another machine over ssh or on this one. The script travels as -EncodedCommand: a multi-line script
// read from standard input is parsed line by line and was seen to end silently with no output when started from a run's lane.
export async function powershellCommand({ host, ssh, script, env = process.env }) {
  const args = ['-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(script, 'utf16le').toString('base64')];
  if (host !== 'local') return { executable: ssh, args: ['-o', 'BatchMode=yes', host, 'powershell ' + args.join(' ')] };
  const system = env.SystemRoot ?? process.env.SystemRoot;
  const [onPath] = process.platform === 'win32' ? await whichAll('powershell', { env }) : [];
  const found = onPath ?? (system ? path.join(system, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe') : null);
  if (!found || !existsSync(found)) throw new Error('Reading this machine needs Windows PowerShell, which was not found here.');
  return { executable: found, args };
}

// This machine, in a runner root of its own: the same lanes and checkouts without a second computer.
export function localTransport({ root, repo }) {
  return {
    label: 'this machine',
    remoteUrl: path.join(root, repo + '.git'),
    pushArgs: [],
    pushEnv: {},
    command: { executable: process.execPath, args: ['--input-type=module', '-'] },
  };
}
