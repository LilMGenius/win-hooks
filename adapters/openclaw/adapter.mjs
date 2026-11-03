// OpenClaw (npm openclaw; https://docs.openclaw.ai/install/installer) is a CLI plus a persistent
// Gateway service, and the two are kept apart: install puts the CLI on through npm at an exact
// version (openclaw's own installers also install through npm, after provisioning Node, which here is
// the node prerequisite), and the service operation installs, starts or stops the Gateway through
// openclaw gateway install/start/stop, the commands that write its systemd user unit, LaunchAgent or
// Scheduled Task. Health is openclaw health --json answering ok, read separately from the service
// being registered: the Gateway takes about 18 s after its unit starts before it is ready (clean
// Ubuntu guest, 2026-11-03). Uninstall removes only the Gateway service (openclaw uninstall --service)
// and the package; ~/.openclaw (state, config, workspaces, agents) is the person's and stays, as the
// upstream uninstall keeps it unless --state or --workspace is named.
import { commandAdapter } from '../../src/adapters.mjs';
import { lifecycleAdapter, notApplicable, route, runArgv, unsupported, userAuth } from '../../src/lifecycle.mjs';
import { npmRoute } from '../npm-global.mjs';

export const PACKAGE = 'openclaw';
export const SOURCES = Object.freeze({
  installer: 'https://docs.openclaw.ai/install/installer',
  uninstall: 'https://docs.openclaw.ai/install/uninstall',
  uninstallCli: 'https://docs.openclaw.ai/cli/uninstall',
  service: 'https://docs.openclaw.ai/cli/gateway/service',
  npm: 'https://www.npmjs.com/package/openclaw',
});

export const parseVersion = (text) => String(text ?? '').match(/OpenClaw\s+(\d{4}\.\d{1,2}\.\d{1,2}(?:-[0-9A-Za-z.]+)?)/)?.[1] ?? null;
const base = commandAdapter({ id: 'openclaw', commands: ['openclaw'], parseVersion });

// Gateway readiness, observed through openclaw's own health check.
export async function gatewayHealth(ctx, { timeoutMs = 30_000 } = {}) {
  const r = await runArgv(['openclaw', 'health', '--json'], ctx, { timeoutMs }).catch(() => null);
  if (!r) return { ok: false, reason: 'openclaw is not on PATH' };
  try { const j = JSON.parse(r.stdout.text); return { ok: r.exit === 0 && j.ok === true }; } catch { return { ok: false, reason: 'health exited ' + r.exit }; }
}

export async function detect(ctx) {
  const d = await base.detect(ctx);
  return { ...d, reachable: d.executable ? (await gatewayHealth(ctx, { timeoutMs: 15_000 })).ok : null };
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const cmd = (...a) => ({ run: ['openclaw', ...a] });

// The Gateway answers only after its startup phases finish; wait for health instead of trusting exit 0.
async function waitHealth(ctx, want, deadlineMs) {
  const end = Date.now() + deadlineMs;
  for (;;) {
    const h = await gatewayHealth(ctx, { timeoutMs: 15_000 });
    if (h.ok === want) return true;
    if (Date.now() > end) return false;
    await sleep(2000);
  }
}

async function serviceApply(ctx, inputs, { runSteps }) {
  const want = inputs.state ?? 'running';
  // --force: openclaw refuses to stop a running operator gateway without it; agenv asked for exactly this.
  const steps = want === 'running' ? [cmd('gateway', 'install'), cmd('gateway', 'start')] : want === 'stopped' ? [cmd('gateway', 'stop', '--force')] : [cmd('uninstall', '--service', '--yes', '--non-interactive')];
  const records = await runSteps(steps, ctx);
  const ok = await waitHealth(ctx, want === 'running', inputs.readyTimeoutMs ?? 90_000);
  if (!ok) return { status: 'failed', summary: want === 'running' ? 'the Gateway service started but openclaw health did not report ok within the deadline' : 'openclaw health still answers after the Gateway was ' + want, records };
  return { status: 'changed', summary: 'Gateway ' + want + ', confirmed by openclaw health', records };
}

const ALL = ['windows', 'macos', 'linux'];

export const adapters = [
  lifecycleAdapter({
    id: 'openclaw',
    surface: 'service',
    commands: ['openclaw'],
    parseVersion,
    detect,
    sources: Object.values(SOURCES),
    defaultVersion: '2026.10.10',
    operations: {
      install: npmRoute({ pkg: PACKAGE, verb: 'install', source: SOURCES.installer, extra: { managerFrom: 'node' } }),
      update: npmRoute({ pkg: PACKAGE, verb: 'install', source: SOURCES.installer, extra: { managerFrom: 'node' } }),
      configure: notApplicable('~/.openclaw/openclaw.json is profile data, which load restores; onboarding is openclaw onboard, run by the person', SOURCES.installer),
      repair: unsupported('openclaw doctor --fix repairs state and config interactively; agenv does not run it on the person\'s behalf', SOURCES.installer),
      auth: userAuth({ instruction: 'sign in to your model providers and channels yourself with openclaw onboard; agenv copies no token', source: SOURCES.installer }),
      service: route({ os: ALL, manager: 'openclaw', requires: ['node'], permissions: ['service'], source: SOURCES.service, plan: () => [], apply: serviceApply, verify: () => true }),
      uninstall: npmRoute({ pkg: PACKAGE, verb: 'uninstall', source: SOURCES.uninstallCli, extra: { plan: () => [{ run: ['openclaw', 'uninstall', '--service', '--yes', '--non-interactive'], allowFailure: true }, { run: ['npm', 'uninstall', '-g', PACKAGE] }] } }),
    },
  }),
];
