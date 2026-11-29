// agenv machine lanes: runs the same command in 1, 3, 6 ... lanes at once on a machine while the machine is sampled, and reports how many
// jobs it carries. The measurement itself is src/machines/lanes.mjs; this file reads the arguments and says the answer in words.
import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { laneWords, measureLanes, sampleScript, startRealSampler } from '../machines/lanes.mjs';
import { runOnMachine } from '../machines/remote-run.mjs';
import { RunRefusal } from '../machines/snapshot-commit.mjs';
import { powershellCommand, transportFactory } from '../machines/transport.mjs';
import { EXIT } from '../schema.mjs';
import { UsageError } from './context.mjs';

const USAGE = 'usage: agenv machine lanes --host <ssh host | local> --runner-root <folder> --counts <1,3,6> [--lanes <n>] [--install "<command>"]... [--no-install] [--out <file>] <worktree> -- <command and arguments>';

export async function lanesCommand(values, m, [worktree, ...command]) {
  const { host } = values;
  const counts = (values.counts ?? '').split(',').map(Number);
  if (!host || !values['runner-root'] || !values.counts || counts.some((n) => !Number.isInteger(n) || n < 1) || new Set(counts).size !== counts.length) throw new UsageError('Name the machine (--host), its runner folder (--runner-root) and the counts to try as whole numbers, such as --counts 1,3,6.\n' + USAGE);
  if (!worktree || !command.length) throw new UsageError('Name the worktree and, after --, the command to run in every lane.\n' + USAGE);
  const available = values.lanes === undefined ? Math.max(...counts) : Number(values.lanes);
  if (!Number.isInteger(available) || available < Math.max(...counts)) throw new UsageError('--lanes must be a whole number at least as large as the biggest count in --counts.');
  const reach = await transportFactory({ host, root: values['runner-root'], env: m.env }).catch((e) => { throw new UsageError(e.message); });
  const install = values['no-install'] ? null : values.install?.length ? values.install.map((s) => s.trim().split(/\s+/).filter(Boolean)) : undefined;
  // The sampler runs for as long as a run may last (an hour) plus ten minutes, and is stopped as soon as each round ends.
  const sampler = await powershellCommand({ host, ssh: reach.ssh, script: sampleScript(60 * 60 + 600), env: m.env }).catch((e) => { throw new UsageError(e.message, EXIT.failure); });
  let result;
  try {
    result = await measureLanes({
      counts,
      startSampler: async () => startRealSampler(sampler),
      runJob: async (jobs, i) => {
        const done = await runOnMachine({
          worktree: path.resolve(worktree), command, install, transportFor: reach.transportFor, root: reach.root, lanes: available,
          holder: 'lanes-' + jobs + '-' + (i + 1), systemTemp: Boolean(values['system-temp']), env: m.env, receiptsDir: path.join(m.stateRoot, 'receipts'), onLine: () => {},
        });
        return { exit: done.exit, seconds: done.receipt?.phases?.run_s ?? done.receipt?.seconds ?? null };
      },
    });
  } catch (e) {
    if (e instanceof RunRefusal) throw new UsageError(e.message, e.exitCode);
    throw new UsageError(e.message, EXIT.failure);
  }
  const lines = laneWords(result);
  if (result.lanes === null) return { status: 'failed', exitCode: EXIT.failure, ...result, lines: [...lines, 'No count ran with every job passing, so no lane count is suggested. Run the command once on its own first: agenv run --host ' + host + ' ...'] };
  lines.push('This machine carries ' + result.lanes + ' at once, the largest count measured with every job passing.');
  if (values.out) {
    const file = path.resolve(values.out);
    mkdirSync(path.dirname(file), { recursive: true });
    writeFileSync(file, JSON.stringify({ lanes: result.lanes, basis: result.basis, measured: result.measured }, null, 1) + '\n');
    lines.push('Written to ' + file + '.');
  }
  return { status: 'satisfied', exitCode: EXIT.ok, ...result, lines };
}
