// agenv load: bring this machine to the profile. Without --approve it prints the plan and its
// digest and changes nothing; with that digest it applies only the planned differences.
import { profileAutostart } from '../autostart.mjs';
import { applyLoad, LoadError, planLoad } from '../load.mjs';
import { builtinRegistry, inspect, loadSupport } from '../inventory.mjs';
import { executorAdapter, planTools } from '../lifecycle.mjs';
import { listAdapter, planLists, toolOwnedPackages } from '../lists.mjs';
import { EXIT } from '../schema.mjs';
import { heldKeys, signingAdapter } from '../signing.mjs';
import { APPLICATION_ROOT, approveCommand, cliProxyApiHome, jobs, profileRoot } from './context.mjs';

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
  const cpaHome = cliProxyApiHome(profile, m.home, m.platform);
  // The manifest lists (npm globals, plugins, extensions, PATH and the rest): what each owner
  // program reports is compared with the profile, and only a missing entry is planned.
  const listCtx = { ...ctx, dataRoot, cliProxyApiHome: cpaHome, applicationRoot: APPLICATION_ROOT, ownedPackages: toolOwnedPackages(profile, registry, ctx) };
  const installing = new Set(toolPlan.filter((t) => t.operation && t.operation !== 'configure').map((t) => t.id));
  const lists = await planLists({ profile, ctx: listCtx, installing });
  const startup = profileAutostart(profile, ctx);
  const autostart = await startup.plan();
  const planned = planLoad({ dataRoot, profile, home: m.home, platform: m.platform, arch: m.arch, cliProxyApiHome: cpaHome, includeSecrets, inventory, toolPlan, support: loadSupport(), signing, lists: lists.desired, autostart });
  const actions = planned.plan.actions.map((a) => ({ actionId: a.action.actionId, adapterId: a.action.adapterId, operation: a.action.operation, target: a.action.inputs.repo ?? a.action.inputs.taskName ?? (a.action.inputs.list ? a.action.inputs.list + (a.action.inputs.item ? ' ' + a.action.inputs.item : '') : a.action.adapterId + (a.action.inputs.version ? ' ' + a.action.inputs.version : '')), requires: a.requires, ...(a.blocked ? { blocked: a.blocked } : {}) }));
  const report = { plan: { digest: planned.digest, actions }, lists: lists.report, ...(planned.derived.length ? { derived: planned.derived } : {}) };
  const derivedLines = planned.derived.map((d) => 'not copied: ' + d.repo + ', which ' + d.owner + ' makes again on this machine');
  const listLines = [...derivedLines, ...lists.report.map((l) => 'list ' + l.key + ': ' + l.declared + ' declared, ' + l.present + ' present, ' + l.missing + ' to add' + (l.note ? ' (' + l.note + ')' : '') + (l.skipped?.length ? '; left to its tool: ' + l.skipped.join(', ') : ''))];
  if (!actions.length) return { status: 'satisfied', exitCode: EXIT.ok, ...report, lines: [...listLines, 'nothing to load; this machine already matches the profile'] };
  const lines = [...listLines, ...actions.map((a) => a.operation + ' ' + a.target + (a.blocked ? ' (blocked, ' + a.blocked.status + ': ' + a.blocked.reason + ')' : a.requires !== 'none' ? ' (' + a.requires + ')' : ''))];
  const next = approveCommand('load', values, ['data-root', 'state-root', 'include-secrets', 'jobs'], planned.digest);
  if (!values.approve) return { status: 'needs-consent', exitCode: EXIT.userAction, ...report, next: next.argv, lines: [...lines, 'to apply this plan run: ' + next.line] };
  // A refused approval is answered before the journal opens, since opening it creates the state
  // root, and a stale or forged request must leave the machine as it was.
  if (values.approve !== planned.digest) return { status: 'needs-consent', exitCode: EXIT.userAction, ...report, next: next.argv, lines: ['approval does not name this plan; to apply the current plan run: ' + next.line] };
  try {
    const adapters = Object.fromEntries(registry.ids().filter((id) => registry.get(id).lifecycle).map((id) => [id, executorAdapter(registry.get(id), ctx)]));
    if (signing) adapters['signing-keys'] = signingAdapter({ dataRoot, gpg: signing.gpg, configuredGpg: m.platform === 'win32' ? profile.git?.gpgProgram?.windows : null, env: m.env, platform: m.platform });
    adapters.lists = listAdapter({ profile, ctx: listCtx });
    adapters.autostart = startup.adapter;
    const run = await applyLoad({ planned, approval: values.approve, stateRoot: m.stateRoot, journal: m.journal(), jobs: parallel, adapters, signal: m.signal, onProgress: m.progress ? progressLines(actions, m.progress) : undefined });
    const results = run.results.map((r) => ({ actionId: r.actionId, operation: r.operation, status: r.status, summary: r.evidence[0]?.summary, ...(r.evidence.length > 1 ? { steps: r.evidence.slice(1).map((e) => e.summary) } : {}) }));
    return { status: run.exitCode === 0 ? 'changed' : 'failed', exitCode: run.exitCode, ...report, runId: run.runId, results, lines: results.map((r) => r.status + ' ' + r.summary) };
  } catch (e) {
    if (e instanceof LoadError) return { status: 'needs-consent', exitCode: EXIT.userAction, ...report, next: next.argv, lines: [e.message + '; to apply the current plan run: ' + next.line] };
    throw e;
  }
}

// One line per action start and end, and one per minute it keeps running, numbered against the plan.
function progressLines(actions, write) {
  const target = new Map(actions.map((a) => [a.actionId, a.operation + ' ' + a.target]));
  let ended = 0;
  return (e) => {
    const what = target.get(e.actionId) ?? e.adapterId + ' ' + e.operation;
    if (e.type === 'start') write('[' + (ended + 1) + '/' + actions.length + '] ' + what);
    else if (e.type === 'running') write('  still ' + what + ' after ' + Math.round(e.elapsedMs / 60_000) + ' min');
    else if (e.type === 'end') { ended++; if (e.status !== 'changed' && e.status !== 'satisfied') write('  ' + e.status + ': ' + what); }
  };
}
