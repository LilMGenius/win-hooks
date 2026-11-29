// How a run reaches the machine that takes the work: where its bare copy of the repository lives, how a commit is pushed there
// and how the runner half (runner-job.mjs) is started. A transport is plain data so a test can aim a run at a folder of its own.
import { existsSync } from 'node:fs';
import path from 'node:path';
import { whichAll } from '../adapters.mjs';
import { gitIn } from './snapshot-commit.mjs';

const REMOTE_START = 'node --input-type=module -; exit $LASTEXITCODE';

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
