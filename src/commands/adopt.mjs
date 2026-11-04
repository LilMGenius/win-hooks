// agenv adopt --profile <id>: show what adopting a catalog profile would change and the permissions
// it asks for; with --approve <digest> apply it and record the adoption.
// agenv follow --profile <id>: show whether a newer revision exists and what it changes. An update
// that asks for nothing new applies on its own under --policy compatible-auto; anything else waits
// for --approve. --stop ends following, --policy sets review or compatible-auto, and --keep
// <resourceKey> keeps that resource the person's own across updates.
import { builtinRegistry, loadSupport } from '../inventory.mjs';
import { CATALOG_ROOT, loadCatalog } from '../profiles/catalog.mjs';
import { FollowError, applyAdoption, followStatus, markStale, planAdoption, readAdoption, setFollow } from '../profiles/follow.mjs';
import { EXIT } from '../schema.mjs';
import { UsageError } from './context.mjs';

async function context(values, m) {
  if (!values.profile) throw new UsageError('name a catalog profile with --profile <id> (agenv catalog lists them)');
  const registry = await builtinRegistry();
  const support = loadSupport();
  const root = m.catalogRoot ?? CATALOG_ROOT;
  const entry = loadCatalog({ registry, support, root }).find((e) => e.id === values.profile);
  if (!entry) throw new UsageError('no catalog profile named ' + values.profile);
  return { registry, support, root, entry, ctx: { env: m.env, platform: m.platform, arch: m.arch, home: m.home, installRoot: m.installRoot } };
}

const describe = (p) => p.planned.plan.actions.map((a) => a.action.operation + ' ' + a.action.adapterId + (a.action.inputs.version ? ' ' + a.action.inputs.version : '') + (a.blocked ? ' (blocked, ' + a.blocked.status + ': ' + a.blocked.reason + ')' : ''));

async function propose(values, m, c, verb) {
  const p = await planAdoption({ root: c.root, entry: c.entry, registry: c.registry, support: c.support, ctx: c.ctx, stateRoot: m.stateRoot });
  const report = { profile: c.entry.id, revision: c.entry.revision, permissions: p.profile.permissions, diff: p.diff, preserved: p.preserved, plan: { digest: p.consent, actions: describe(p) } };
  if (!values.approve) return { status: 'needs-consent', exitCode: EXIT.userAction, ...report, lines: [...report.plan.actions, 'asks for: ' + p.profile.permissions.join(', '), ...p.preserved.map((x) => 'kept as yours: ' + x.resourceKey), 'to apply run: agenv ' + verb + ' --profile ' + c.entry.id + ' --approve ' + p.consent] };
  // A stale or forged approval changes nothing, the state root included.
  if (values.approve !== p.consent) return { status: 'needs-consent', exitCode: EXIT.userAction, ...report, lines: ['approval does not name this plan; the current one is ' + p.consent] };
  const { run, adoption } = await applyAdoption({ entry: c.entry, adoptionPlan: p, approval: values.approve, registry: c.registry, ctx: c.ctx, stateRoot: m.stateRoot, journal: m.journal(), policy: values.policy, signal: m.signal });
  const results = run.results.map((r) => ({ operation: r.operation, status: r.status, summary: r.evidence[0]?.summary }));
  return { status: run.exitCode === 0 ? 'changed' : 'failed', exitCode: run.exitCode, ...report, results, adoption, lines: results.map((r) => r.status + ' ' + r.summary) };
}

export async function adopt(values, m) {
  try { return await propose(values, m, await context(values, m), 'adopt'); }
  catch (e) { if (e instanceof FollowError) return { status: 'failed', exitCode: e.exitCode, error: e.code, lines: [e.message] }; throw e; }
}

export async function follow(values, m) {
  try {
    const c = await context(values, m);
    if (values.stop || values.policy || values.keep) {
      const a = setFollow(m.stateRoot, c.entry.id, { ...(values.stop ? { following: false } : {}), ...(values.policy ? { policy: values.policy } : {}), ...(values.keep ? { override: values.keep } : {}) });
      return { status: 'changed', exitCode: EXIT.ok, adoption: a, lines: [c.entry.id + ': ' + (a.following ? 'following under ' + a.policy : 'not following') + (a.overrides.length ? '; kept as yours: ' + a.overrides.join(', ') : '')] };
    }
    const s = followStatus({ stateRoot: m.stateRoot, root: c.root, entry: c.entry });
    if (s.status === 'not-adopted') return { status: 'failed', exitCode: EXIT.invalidInput, follow: s, lines: [c.entry.id + ' is not adopted here; run agenv adopt --profile ' + c.entry.id] };
    if (s.status !== 'update-available') return { status: 'satisfied', exitCode: EXIT.ok, follow: s, lines: [c.entry.id + ': ' + (s.status === 'stopped' ? 'not following; no update is applied' : 'on the current revision')] };
    markStale(m.stateRoot, c.entry.id, s.stale);
    const summary = [c.entry.id + ': a newer revision is available (' + s.reason + ')', ...s.diff.tools.added.map((t) => '  adds ' + t), ...s.diff.tools.removed.map((t) => '  drops ' + t), ...s.diff.tools.changed.map((t) => '  ' + t.id + ' ' + t.from + ' -> ' + t.to), ...s.diff.permissions.added.map((p) => '  asks for ' + p)];
    if (!s.needsConsent && !values.approve) {
      const p = await planAdoption({ root: c.root, entry: c.entry, registry: c.registry, support: c.support, ctx: c.ctx, stateRoot: m.stateRoot });
      const out = await propose({ ...values, approve: p.consent }, m, c, 'follow');
      return { ...out, follow: s, lines: [...summary, ...out.lines] };
    }
    const out = await propose(values, m, c, 'follow');
    return { ...out, follow: s, lines: [...summary, ...out.lines] };
  } catch (e) { if (e instanceof FollowError) return { status: 'failed', exitCode: e.exitCode, error: e.code, lines: [e.message] }; throw e; }
}

export { readAdoption };

