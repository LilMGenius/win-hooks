// Compiles desired state and observed state into a plan whose bytes depend only on what is
// relevant: the profile revision, the platform, each action's adapter, operation, normalized
// inputs and the digest of the resources it touches as observed. Observation times, process
// ids and the home path never enter it. Ordering is a topological sort with ties broken by
// action id, so equal inputs always give byte-identical plans. Everything that would stop a
// correct apply (a dependency cycle, two actions wanting one resource differently, an install
// with no pinned version or a download with no digest) fails here, before anything runs.
// Upstream versions are resolved by the caller before compiling; the planner never fetches.
import { canonical, actionId, digest, portable } from './canonical.mjs';
import { supportCell } from './inventory.mjs';
import { EXIT, parse } from './schema.mjs';

export class PlanError extends Error {
  constructor(code, message, detail) {
    super(message);
    this.code = code;
    this.detail = detail;
    this.exitCode = EXIT.invalidInput;
  }
}

const PINNED = new Set(['install', 'update']);

export function compilePlan({ profileRevision, platform, desired, observed = {}, support, approvedPermissions = [], overrides = [], home }) {
  const preserved = [];
  const items = [];
  const writers = new Map();
  for (const raw of desired) {
    const d = portable({ after: [], soft: [], reads: [], permissions: [], ...raw }, home);
    for (const field of ['id', 'adapterId', 'operation']) if (!d[field]) throw new PlanError('invalid-desired', 'desired action lacks ' + field, d);
    if (PINNED.has(d.operation) && !d.inputs?.version && !d.block) throw new PlanError('unpinned', d.id + ' installs or updates without a pinned version', d.id);
    if (d.inputs?.download && !/^[0-9a-f]{64}$/.test(d.inputs.download.sha256 ?? '')) throw new PlanError('missing-digest', d.id + ' downloads without a sha256 digest', d.id);
    const kept = d.writes.filter((k) => !overrides.includes(k));
    for (const k of d.writes.filter((w) => overrides.includes(w))) preserved.push({ resourceKey: k, desiredBy: d.id, reason: 'local override' });
    if (d.writes.length && !kept.length) continue;
    d.writes = kept;
    for (const k of d.writes) {
      const prior = writers.get(k);
      if (prior && canonical(prior.inputs ?? {}) !== canonical(d.inputs ?? {})) throw new PlanError('conflicting-desired', k + ' is wanted differently by ' + prior.id + ' and ' + d.id, [prior.id, d.id]);
      if (!prior) writers.set(k, d);
    }
    items.push(d);
  }
  const byLocal = new Map(items.map((d) => [d.id, d]));
  const actions = new Map();
  for (const d of items) {
    const resourceKeys = [...new Set([...d.writes, ...d.reads])].sort();
    const state = Object.fromEntries(resourceKeys.map((k) => [k, observed[k]?.digest ?? null]));
    const action = { schemaVersion: 1, adapterId: d.adapterId, operation: d.operation, inputs: d.inputs ?? {}, resourceKeys, expectedStateDigest: digest(state) };
    action.actionId = actionId(action);
    parse('action', action);
    const cell = support ? supportCell(support, { adapter: d.adapterId, os: platform.os, arch: platform.arch, operation: d.operation }) : { status: 'unverified' };
    const missing = d.permissions.filter((p) => !approvedPermissions.includes(p)).sort();
    // A preflight blocker (a missing manager, a copy another installer owns) is planned as a
    // blocked action, so the person sees why before approving and nothing runs for it.
    const requires = d.block ? 'blocked' : ['unsupported', 'not-applicable'].includes(cell.status) ? 'unsupported' : missing.length ? 'consent' : 'none';
    actions.set(d.id, { local: d, action, requires, permissions: [...d.permissions].sort(), support: cell.status, blocked: d.block ?? null });
  }
  // Edges: an explicit after, and every reader of a resource after each writer of it.
  const edges = new Map(items.map((d) => [d.id, new Set()]));
  // soft: runs after those actions end, whatever their outcome, so it orders without depending.
  const softEdges = new Map(items.map((d) => [d.id, new Set(d.soft.filter((s) => byLocal.has(s) && s !== d.id))]));
  for (const d of items) {
    for (const a of d.after) {
      if (!byLocal.has(a)) throw new PlanError('unknown-dependency', d.id + ' waits for unknown ' + a, d.id);
      edges.get(d.id).add(a);
    }
    for (const k of d.reads) { const w = writers.get(k); if (w && w.id !== d.id && byLocal.has(w.id)) edges.get(d.id).add(w.id); }
  }
  const order = [];
  const state = new Map();
  const visit = (id, stack) => {
    if (state.get(id) === 'done') return;
    if (state.get(id) === 'open') throw new PlanError('cycle', 'dependency cycle: ' + [...stack.slice(stack.indexOf(id)), id].join(' -> '), stack);
    state.set(id, 'open');
    const deps = [...edges.get(id), ...softEdges.get(id)].sort((a, b) => actions.get(a).action.actionId.localeCompare(actions.get(b).action.actionId));
    for (const dep of deps) visit(dep, [...stack, id]);
    state.set(id, 'done');
    order.push(id);
  };
  for (const id of [...actions.keys()].sort((a, b) => actions.get(a).action.actionId.localeCompare(actions.get(b).action.actionId))) visit(id, []);
  const plan = {
    schemaVersion: 1,
    kind: 'plan',
    profileRevision,
    platform: { os: platform.os, arch: platform.arch },
    actions: order.map((id) => {
      const a = actions.get(id);
      const soft = [...softEdges.get(id)].filter((s) => !edges.get(id).has(s)).map((s) => actions.get(s).action.actionId).sort();
      return { action: a.action, dependsOn: [...edges.get(id)].map((dep) => actions.get(dep).action.actionId).sort(), ...(soft.length ? { runsAfter: soft } : {}), requires: a.requires, permissions: a.permissions, support: a.support, ...(a.blocked ? { blocked: { status: a.blocked.status, code: a.blocked.code, reason: a.blocked.reason } } : {}) };
    }),
    preserved: preserved.sort((x, y) => x.resourceKey.localeCompare(y.resourceKey)),
  };
  parse('plan', plan);
  const bytes = canonical(plan);
  return { plan, bytes, digest: digest(plan) };
}
