// The profile chooses ownership, not commands. Native entries have no scheduler write path.
import { readFileSync } from 'node:fs';
import { digest } from './canonical.mjs';
import { runArgv } from './lifecycle.mjs';
import { definition, ownedName } from './platform/startup.mjs';
import { CURRENT_USER, windowsLogon } from './platform/windows-logon.mjs';

const product = JSON.parse(readFileSync(new URL('../manifest.json', import.meta.url), 'utf8'));
const health = {
  ima2: { args: ['ping'], answers: () => true },
  bsk: { args: ['status', '--json'], answers: (text) => Boolean(JSON.parse(text)?.daemon_version) },
  tailscale: { args: ['status', '--json'], answers: (text) => JSON.parse(text)?.BackendState === 'Running' },
};

export function logonDefinition(id, user = CURRENT_USER) {
  if (id !== 'ima2') throw new Error('no owned logon task for ' + id);
  // Resolve the installed CLI in the fresh logon environment. Calling an Application (including
  // an npm .cmd) avoids loading a profile or pinning a transient shell's PATH into the task.
  const launch = '$ErrorActionPreference = "Stop"; $cli = Get-Command ima2 -CommandType Application | Select-Object -First 1; & $cli.Source start; exit $LASTEXITCODE';
  const encoded = Buffer.from(launch, 'utf16le').toString('base64');
  const headlessArgs = '%SystemRoot%\\System32\\WindowsPowerShell\\v1.0\\powershell.exe -NoProfile -NonInteractive -EncodedCommand ' + encoded;
  return definition('win32', { name: ownedName(id), user, headlessArgs, logonDelay: 'PT1M', restart: product.tasks.cliProxyApi });
}

const keyOf = (id) => 'service:' + ownedName(id);
const taskDigest = (task) => digest({ sid: task.sid, xml: task.xml });

export function profileAutostart(profile, ctx, { scheduler = windowsLogon(ctx), run = runArgv } = {}) {
  const entries = ctx.platform === 'win32' ? Object.entries(profile.autostart ?? {}) : [];
  const logon = entries.filter(([, owner]) => owner === 'logon').map(([id]) => id);
  const read = (id) => scheduler.read(ownedName(id), logonDefinition(id).text);
  return {
    async plan() {
      const desired = [], observed = {};
      for (const id of logon) {
        const task = await read(id);
        if (task.matches) continue;
        const key = keyOf(id);
        observed[key] = { digest: taskDigest(task) };
        const block = task.xml && !task.owned ? { status: 'conflict', code: 'task-owned-elsewhere', reason: ownedName(id) + ' already exists without this user’s agenv registration; left unchanged' } : null;
        desired.push({ id: key, adapterId: 'autostart', operation: 'service', inputs: { id, taskName: ownedName(id), definition: digest(logonDefinition(id).text) }, writes: [key], permissions: ['service'], ...(block ? { block } : {}) });
      }
      return { desired, observed };
    },
    adapter: {
      async observe(keys) {
        return Object.fromEntries(await Promise.all(logon.filter((id) => keys.includes(keyOf(id))).map(async (id) => [keyOf(id), taskDigest(await read(id))])));
      },
      async apply(action) {
        const { id, taskName } = action.inputs;
        const task = await read(id);
        if (task.matches) return { status: 'satisfied', summary: taskName + ' already matches' };
        if (digest({ [keyOf(id)]: taskDigest(task) }) !== action.expectedStateDigest || (task.xml && !task.owned)) return { status: 'conflict', summary: taskName + ' changed before registration; left unchanged' };
        await scheduler.register(taskName, logonDefinition(id, task.sid).bytes);
        if (!(await read(id)).matches) return { status: 'failed', summary: taskName + ' did not match after registration' };
        return { status: 'changed', summary: 'registered ' + taskName + ' for the next logon', changedResources: [keyOf(id)] };
      },
    },
    async verify() {
      const checks = [];
      for (const [id, owner] of entries) {
        if (owner === 'logon') {
          const label = ownedName(id) + ' logon task matches';
          try { checks.push({ ok: (await read(id)).matches, label }); }
          catch (e) { checks.push({ ok: false, label, reason: e.message }); }
        }
        const spec = health[id];
        const label = [id, ...spec.args].join(' ') + ' responds';
        try {
          const r = await run([id, ...spec.args], ctx, { timeoutMs: 10_000 });
          const ok = r.status === 'satisfied' && spec.answers(r.stdout.text);
          checks.push({ ok, label, ...(ok ? {} : { reason: r.timedOut ? 'timed out' : r.status !== 'satisfied' ? 'command failed' : 'daemon did not report ready' }) });
        } catch (e) { checks.push({ ok: false, label, reason: e.message }); }
      }
      return checks;
    },
  };
}
