// agenv load: bring this machine to the profile. Without --approve it prints the plan and its
// digest and changes nothing; with that digest it applies only the planned differences.
import { applyLoad, LoadError, planLoad } from '../load.mjs';
import { builtinRegistry, inspect, loadSupport } from '../inventory.mjs';
import { EXIT } from '../schema.mjs';
import { cliProxyApiHome, jobs, profileRoot } from './context.mjs';

export async function load(values, m) {
  const parallel = jobs(values);
  const { dataRoot, profile } = profileRoot(values, m.env);
  const registry = builtinRegistry();
  const select = (profile.tools ?? []).map((t) => t.id).filter((id) => registry.get(id));
  const inventory = select.length ? await inspect({ registry, select, ctx: { env: m.env, platform: m.platform, home: m.home } }) : null;
  const planned = planLoad({ dataRoot, profile, home: m.home, platform: m.platform, arch: m.arch, cliProxyApiHome: cliProxyApiHome(profile, m.home, m.platform), includeSecrets: Boolean(values['include-secrets']), inventory, support: loadSupport() });
  const actions = planned.plan.actions.map((a) => ({ actionId: a.action.actionId, adapterId: a.action.adapterId, operation: a.action.operation, target: a.action.inputs.repo ?? a.action.adapterId, requires: a.requires }));
  const report = { plan: { digest: planned.digest, actions } };
  if (!actions.length) return { status: 'satisfied', exitCode: EXIT.ok, ...report, lines: ['nothing to load; this machine already matches the profile'] };
  const lines = actions.map((a) => a.operation + ' ' + a.target + (a.requires !== 'none' ? ' (' + a.requires + ')' : ''));
  if (!values.approve) return { status: 'needs-consent', exitCode: EXIT.userAction, ...report, lines: [...lines, 'to apply this plan run: agenv load --approve ' + planned.digest] };
  try {
    const run = await applyLoad({ planned, approval: values.approve, stateRoot: m.stateRoot, journal: m.journal(), jobs: parallel });
    const results = run.results.map((r) => ({ actionId: r.actionId, operation: r.operation, status: r.status, summary: r.evidence[0]?.summary }));
    return { status: run.exitCode === 0 ? 'changed' : 'failed', exitCode: run.exitCode, ...report, runId: run.runId, results, lines: results.map((r) => r.status + ' ' + r.summary) };
  } catch (e) {
    if (e instanceof LoadError) return { status: 'needs-consent', exitCode: EXIT.userAction, ...report, lines: [e.message + '; the current plan is ' + planned.digest] };
    throw e;
  }
}
