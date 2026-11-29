// agenv run: runs a command at your commit on another machine, in a free lane there, and keeps a receipt. The machine holds no sign-in,
// signing key or token: your commit goes to a bare copy of the repository on it, and the command runs in a checkout of that commit.
import path from 'node:path';
import { findGit, RunRefusal } from '../machines/snapshot-commit.mjs';
import { findSsh, localTransport, sshTransport } from '../machines/transport.mjs';
import { runOnMachine, showLanes, summaryLine } from '../machines/remote-run.mjs';
import { UsageError } from './context.mjs';

const USAGE = 'usage: agenv run --host <ssh host | local> --runner-root <folder on that machine> [--lanes <n>] [--install "<command>"]... [--no-install] [--commit <sha>] [--holder <name>] [--timeout <minutes>] [--wait <minutes>] [--receipt <file>] <worktree> -- <command and arguments>\n       agenv run --show --host <ssh host | local> --runner-root <folder> [--lanes <n>]';

function positive(label, value, fallback) {
  if (value === undefined) return fallback;
  const n = Number(value);
  if (!(n > 0)) throw new UsageError(label + ' takes a number above 0, got ' + value);
  return n;
}

// "npm ci --ignore-scripts" becomes ['npm', 'ci', '--ignore-scripts']: an install step is a program and its arguments, never shell text.
const stepOf = (text) => text.trim().split(/\s+/).filter(Boolean);

export async function runCommand(values, m) {
  const [worktree, ...command] = m.args ?? [];
  const host = values.host;
  const root = values['runner-root'];
  if (!host || !root) throw new UsageError('agenv run needs --host (an ssh host name, or local for a folder on this machine) and --runner-root (the folder on that machine that holds its copies and lanes).\n' + USAGE);
  const lanes = positive('--lanes', values.lanes, 1);
  if (!Number.isInteger(lanes)) throw new UsageError('--lanes takes a whole number, got ' + values.lanes);
  const lines = [];
  const onLine = (text) => (m.live && !values.json ? m.live(text) : lines.push(text.replace(/\n$/, '')));
  let transportFor;
  if (host === 'local') {
    transportFor = (repo) => localTransport({ root: path.resolve(root), repo });
  } else {
    const ssh = await findSsh(await findGit(m.env), m.env);
    if (!ssh) throw new UsageError('No ssh program was found on this machine, and agenv run reaches ' + host + ' with it.');
    transportFor = (repo) => sshTransport({ host, root, repo, ssh });
  }
  if (values.show) {
    const shown = await showLanes({ transportFor, root: host === 'local' ? path.resolve(root) : root, lanes, onLine });
    return { status: shown.exit === 0 ? 'satisfied' : 'failed', exitCode: shown.exit, lines };
  }
  if (!worktree || !command.length) throw new UsageError('agenv run needs a worktree and, after --, the command to run there.\n' + USAGE);
  const install = values['no-install'] ? null : values.install?.length ? values.install.map(stepOf) : undefined;
  try {
    const done = await runOnMachine({
      worktree: path.resolve(worktree), commit: values.commit, holder: values.holder, command, install, transportFor,
      root: host === 'local' ? path.resolve(root) : root, lanes,
      timeoutMinutes: positive('--timeout', values.timeout, undefined), waitMinutes: positive('--wait', values.wait, undefined),
      systemTemp: Boolean(values['system-temp']), env: m.env, receiptFile: values.receipt?.[0], receiptsDir: path.join(m.stateRoot, 'receipts'), onLine,
    });
    onLine(summaryLine(done) + '\n');
    return { status: done.exit === 0 ? 'satisfied' : 'failed', exitCode: done.exit, receipt: done.receiptFile, lines };
  } catch (e) {
    if (!(e instanceof RunRefusal)) throw e;
    return { status: 'failed', exitCode: e.exitCode, error: e.message, lines: [...lines, 'agenv run: ' + e.message] };
  }
}
