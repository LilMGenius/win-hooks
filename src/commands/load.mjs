// agenv load: bring this machine to the profile. Without --approve it prints the plan and its
// digest and changes nothing; with that digest it applies only the planned differences.
import { applyLoad, LoadError, planLoad } from '../load.mjs';
import { builtinRegistry, inspect, loadSupport } from '../inventory.mjs';
import { executorAdapter, planTools } from '../lifecycle.mjs';
import { EXIT } from '../schema.mjs';
import { heldKeys, signingAdapter } from '../signing.mjs';
import { approveCommand, cliProxyApiHome, jobs, profileRoot } from './context.mjs';

export async function load(values, m) {
  const parallel = jobs(values);
  const { dataRoot, profile } = profileRoot(values, m.env);
  const registry = await builtinRegistry();
  const select = (profile.tools ?? []).map((t) => t.id).filter((id) => registry.get(id));
  const ctx = { env: m.env, platform: m.platform, arch: m.arch, home: m.home, installRoot: m.installRoot };
  const inventory = select.length ? await inspect({ registry, select, ctx }) : null;
  const toolPlan = (profile.tools ?? []).length ? await planTools({ registry, profile, inventory, ctx }) : [];
  const includeSecrets = Boolean(values['include-secrets']);
  const signing = profile.signingKeys && includeSecrets ? await heldKeys({ keys: profile.signingKeys.keys, env: m.env, platform: m.platform }) : null;
  const planned = planLoad({ dataRoot, profile, home: m.home, platform: m.platform, arch: m.arch, cliProxyApiHome: cliProxyApiHome(profile, m.home, m.platform), includeSecrets, inventory, toolPlan, support: loadSupport(), signing });
  const actions = planned.plan.actions.map((a) => ({ actionId: a.action.actionId, adapterId: a.action.adapterId, operation: a.action.operation, target: a.action.inputs.repo ?? a.action.adapterId + (a.action.inputs.version ? ' ' + a.action.inputs.version : ''), requires: a.requires, ...(a.blocked ? { blocked: a.blocked } : {}) }));
  const report = { plan: { digest: planned.digest, actions } };
  if (!actions.length) return { status: 'satisfied', exitCode: EXIT.ok, ...report, lines: ['nothing to load; this machine already matches the profile'] };
  const lines = actions.map((a) => a.operation + ' ' + a.target + (a.blocked ? ' (blocked, ' + a.blocked.status + ': ' + a.blocked.reason + ')' : a.requires !== 'none' ? ' (' + a.requires + ')' : ''));
  const next = approveCommand('load', values, ['data-root', 'state-root', 'include-secrets', 'jobs'], planned.digest);
  if (!values.approve) return { status: 'needs-consent', exitCode: EXIT.userAction, ...report, next: next.argv, lines: [...lines, 'to apply this plan run: ' + next.line] };
  // A refused approval is answered before the journal opens, since opening it creates the state
  // root, and a stale or forged request must leave the machine as it was.
  if (values.approve !== planned.digest) return { status: 'needs-consent', exitCode: EXIT.userAction, ...report, next: next.argv, lines: ['approval does not name this plan; to apply the current plan run: ' + next.line] };
  try {
    const adapters = Object.fromEntries(registry.ids().filter((id) => registry.get(id).lifecycle).map((id) => [id, executorAdapter(registry.get(id), ctx)]));
    if (signing) adapters['signing-keys'] = signingAdapter({ dataRoot, gpg: signing.gpg, env: m.env, platform: m.platform });
    const run = await applyLoad({ planned, approval: values.approve, stateRoot: m.stateRoot, journal: m.journal(), jobs: parallel, adapters, signal: m.signal });
    const results = run.results.map((r) => ({ actionId: r.actionId, operation: r.operation, status: r.status, summary: r.evidence[0]?.summary, ...(r.evidence.length > 1 ? { steps: r.evidence.slice(1).map((e) => e.summary) } : {}) }));
    return { status: run.exitCode === 0 ? 'changed' : 'failed', exitCode: run.exitCode, ...report, runId: run.runId, results, lines: results.map((r) => r.status + ' ' + r.summary) };
  } catch (e) {
    if (e instanceof LoadError) return { status: 'needs-consent', exitCode: EXIT.userAction, ...report, next: next.argv, lines: [e.message + '; to apply the current plan run: ' + next.line] };
    throw e;
  }
}
