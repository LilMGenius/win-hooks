// Runs a compiled plan. An action starts when every action it depends on has completed and no
// running action shares one of its resource keys; up to --jobs actions run at once through
// p-queue (MIT, sindresorhus/p-queue 10, used as shipped). Each action holds cross-process locks
// on its keys while it runs, re-reads the state it was planned against and stops as a conflict
// if that moved, so another process or a person editing the same file is never overwritten.
// Cancellation or a lost lock stops scheduling: what was running finishes, nothing new starts.
// A failed action fails its dependents and leaves independent actions to complete. Retrying a
// write needs the adapter to declare that operation idempotent; otherwise it runs once.
// Every action runs against a deadline: an apply that has not settled by then is reported failed
// with its adapter and operation named, its locks are released and the run goes on, so one step
// that never returns cannot hold a load open (measured 2026-11-03: a load on the clean Windows
// guest sat 75 minutes with no child, no socket and no journal growth after its 34th action).
// An adapter whose step legitimately runs longer (a winget install of a multi-gigabyte editor)
// names its own deadline for that action with deadlineMs(action).
// While an action runs it reports a running event every heartbeatMs with its elapsed time, so a
// long step (a winget install downloading a multi-gigabyte editor) reads as progress to whoever
// watches the log; silence then means the process itself stopped (measured 2026-11-06: the clean
// guest's stall detector stopped a load 12 minutes into Unity's install, which wrote no line).
import PQueue from 'p-queue';
import { digest } from './canonical.mjs';
import { acquire } from './locks.mjs';
import { exitCodeFor, parse } from './schema.mjs';

const blank = { installed: null, executable: null, reachable: null, authenticated: null, inferenceVerified: null };
const span = (ms) => (ms < 60_000 ? ms / 1000 + ' s' : Math.round(ms / 60_000) + ' min');

function result(action, status, summary, extra = {}) {
  return parse('result', {
    schemaVersion: 1,
    operation: action.operation,
    actionId: action.actionId,
    status,
    evidence: [{ kind: 'observation', summary: String(summary).slice(0, 2000) }, ...(extra.evidence ?? [])],
    changedResources: extra.changedResources ?? [],
    rollbackCapability: extra.rollbackCapability ?? 'none',
    observations: { ...blank, ...(extra.observations ?? {}) },
  });
}

// consented means the person approved this exact plan, permissions included, so its consent
// actions run; without it they report needs-consent.
export async function execute({ plan, adapters, jobs = 1, lockRoot, signal, maxRetries = 2, consented = false, actionTimeoutMs = 30 * 60_000, heartbeatMs = 60_000, onEvent = () => {} }) {
  if (!Number.isInteger(jobs) || jobs < 1 || jobs > 16) throw new Error('jobs must be an integer from 1 to 16');
  if (!Number.isInteger(actionTimeoutMs) || actionTimeoutMs <= 0) throw new Error('actionTimeoutMs must be a positive integer');
  if (!Number.isInteger(heartbeatMs) || heartbeatMs <= 0) throw new Error('heartbeatMs must be a positive integer');
  const entries = plan.actions.map((e) => ({ ...e, id: e.action.actionId }));
  const byId = new Map(entries.map((e) => [e.id, e]));
  const results = new Map();
  const running = new Set();
  const startedAt = new Map();
  let stopped = null;
  const queue = new PQueue({ concurrency: jobs });
  const conflicts = (e) => [...running].some((r) => byId.get(r).action.resourceKeys.some((k) => e.action.resourceKeys.includes(k)));
  // runsAfter orders only: the action waits for those to end, whatever their outcome.
  const ready = (e) => !results.has(e.id) && !running.has(e.id) && e.dependsOn.every((d) => results.has(d)) && (e.runsAfter ?? []).every((d) => results.has(d) || !byId.has(d));
  let settle;
  const finished = new Promise((r) => { settle = r; });

  const finish = (e, r) => {
    results.set(e.id, r);
    running.delete(e.id);
    const at = Date.now();
    // An action that did not complete names its cause, the summary its result carries.
    const done = r.status === 'changed' || r.status === 'satisfied';
    onEvent({ type: 'end', actionId: e.id, adapterId: e.action.adapterId, operation: e.action.operation, status: r.status, ...(done ? {} : { reason: r.evidence[0]?.summary ?? null }), durationMs: startedAt.has(e.id) ? at - startedAt.get(e.id) : 0, at });
    schedule();
  };

  // The apply raced against the action's deadline; the abort tells an adapter that honors its
  // signal to stop, and the rejection ends the wait for one that does not.
  const applyWithin = async (adapter, e) => {
    const limit = adapter.deadlineMs?.(e.action) ?? actionTimeoutMs;
    const ac = new AbortController();
    let timer;
    const work = Promise.resolve().then(() => adapter.apply(e.action, { signal: signal ? AbortSignal.any([signal, ac.signal]) : ac.signal }));
    const deadline = new Promise((_, reject) => {
      // lingering carries the apply that is still running, so its locks stay held until it ends.
      timer = setTimeout(() => { ac.abort(); reject(Object.assign(new Error(e.action.adapterId + ' ' + e.action.operation + ' did not finish within ' + span(limit)), { code: 'deadline', lingering: work })); }, limit);
    });
    try { return await Promise.race([work, deadline]); }
    finally { clearTimeout(timer); }
  };

  const runOne = async (e) => {
    const adapter = adapters[e.action.adapterId];
    let release = null;
    let lingering = null;
    let beat = null;
    try {
      if (!adapter) return finish(e, result(e.action, 'unsupported', 'no adapter ' + e.action.adapterId + ' is installed'));
      release = await acquire(e.action.resourceKeys, { lockRoot, onCompromised: (err) => { stopped ??= 'lock lost on ' + err.resourceKey; onEvent({ type: 'lock-lost', actionId: e.id, at: Date.now() }); } });
      const state = await adapter.observe(e.action.resourceKeys);
      if (digest(state) !== e.action.expectedStateDigest) return finish(e, result(e.action, 'conflict', 'state of ' + e.action.resourceKeys.join(', ') + ' changed after the plan was made'));
      startedAt.set(e.id, Date.now());
      onEvent({ type: 'start', actionId: e.id, adapterId: e.action.adapterId, operation: e.action.operation, at: startedAt.get(e.id) });
      beat = setInterval(() => { const at = Date.now(); onEvent({ type: 'running', actionId: e.id, adapterId: e.action.adapterId, operation: e.action.operation, elapsedMs: at - startedAt.get(e.id), at }); }, heartbeatMs);
      const retryable = adapter.idempotent?.[e.action.operation] === true;
      for (let attempt = 0; ; attempt++) {
        try {
          const out = await applyWithin(adapter, e);
          return finish(e, result(e.action, out.status ?? 'changed', out.summary ?? e.action.operation + ' done', out));
        } catch (err) {
          if (err.lingering) lingering = err.lingering;
          if (err.transient && retryable && attempt < maxRetries && !signal?.aborted && !stopped) continue;
          return finish(e, result(e.action, 'failed', (err.code ? err.code + ': ' : '') + err.message));
        }
      }
    } catch (err) {
      finish(e, result(e.action, 'failed', (err.code ? err.code + ': ' : '') + err.message));
    } finally {
      clearInterval(beat);
      // An apply abandoned at its deadline may still be writing: its resources stay locked until it
      // ends, so no other writer takes them mid-change.
      // Its rejection was already reported as the deadline failure; only the release order matters.
      if (release && lingering) lingering.catch(() => {}).finally(() => release());
      else if (release) await release();
    }
  };

  function schedule() {
    if (signal?.aborted) stopped ??= 'cancelled';
    for (const e of entries) {
      if (!ready(e)) continue;
      const failedDep = e.dependsOn.find((d) => !['satisfied', 'changed'].includes(results.get(d).status));
      if (failedDep) { finish(e, result(e.action, 'failed', 'dependency ' + failedDep + ' did not complete')); return; }
      if (stopped) { finish(e, result(e.action, 'cancelled', 'not started: ' + stopped)); return; }
      if (e.requires === 'blocked') { finish(e, result(e.action, e.blocked.status, e.blocked.code + ': ' + e.blocked.reason)); return; }
      if (e.requires === 'consent' && !consented) { finish(e, result(e.action, 'needs-consent', 'needs approval for ' + e.permissions.join(', '))); return; }
      if (e.requires === 'unsupported') { finish(e, result(e.action, 'unsupported', 'support cell is ' + e.support)); return; }
      if (conflicts(e) || running.size >= jobs) continue;
      running.add(e.id);
      queue.add(() => runOne(e));
    }
    // Nothing running and actions left means each waits on an action that will never finish (an id
    // no action in the plan provides, or a cycle); they fail here instead of holding the run open.
    if (running.size === 0 && results.size < entries.length) {
      const e = entries.find((x) => !results.has(x.id));
      const d = e.dependsOn.find((x) => !results.has(x));
      return finish(e, result(e.action, 'failed', 'never started: it depends on ' + String(d).slice(0, 12) + (byId.has(d) ? ', which never finished' : ', which no action in this plan provides')));
    }
    if (results.size === entries.length) settle();
  }

  signal?.addEventListener('abort', () => schedule(), { once: true });
  schedule();
  if (entries.length === 0) settle();
  await finished;
  await queue.onIdle();
  const ordered = entries.map((e) => results.get(e.id));
  return { results: ordered, exitCode: ordered.length ? exitCodeFor(ordered) : 0, stopped };
}
