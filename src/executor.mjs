// Runs a compiled plan. An action starts when every action it depends on has completed and no
// running action shares one of its resource keys; up to --jobs actions run at once through
// p-queue (MIT, sindresorhus/p-queue 10, used as shipped). Each action holds cross-process locks
// on its keys while it runs, re-reads the state it was planned against and stops as a conflict
// if that moved, so another process or a person editing the same file is never overwritten.
// Cancellation or a lost lock stops scheduling: what was running finishes, nothing new starts.
// A failed action fails its dependents and leaves independent actions to complete. Retrying a
// write needs the adapter to declare that operation idempotent; otherwise it runs once.
import PQueue from 'p-queue';
import { digest } from './canonical.mjs';
import { acquire } from './locks.mjs';
import { exitCodeFor, parse } from './schema.mjs';

const blank = { installed: null, executable: null, reachable: null, authenticated: null, inferenceVerified: null };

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
export async function execute({ plan, adapters, jobs = 1, lockRoot, signal, maxRetries = 2, consented = false, onEvent = () => {} }) {
  if (!Number.isInteger(jobs) || jobs < 1 || jobs > 16) throw new Error('jobs must be an integer from 1 to 16');
  const entries = plan.actions.map((e) => ({ ...e, id: e.action.actionId }));
  const byId = new Map(entries.map((e) => [e.id, e]));
  const results = new Map();
  const running = new Set();
  let stopped = null;
  const queue = new PQueue({ concurrency: jobs });
  const conflicts = (e) => [...running].some((r) => byId.get(r).action.resourceKeys.some((k) => e.action.resourceKeys.includes(k)));
  const ready = (e) => !results.has(e.id) && !running.has(e.id) && e.dependsOn.every((d) => results.has(d));
  let settle;
  const finished = new Promise((r) => { settle = r; });

  const finish = (e, r) => {
    results.set(e.id, r);
    running.delete(e.id);
    onEvent({ type: 'end', actionId: e.id, status: r.status, at: Date.now() });
    schedule();
  };

  const runOne = async (e) => {
    const adapter = adapters[e.action.adapterId];
    let release = null;
    try {
      if (!adapter) return finish(e, result(e.action, 'unsupported', 'no adapter ' + e.action.adapterId + ' is installed'));
      release = await acquire(e.action.resourceKeys, { lockRoot, onCompromised: (err) => { stopped ??= 'lock lost on ' + err.resourceKey; onEvent({ type: 'lock-lost', actionId: e.id, at: Date.now() }); } });
      const state = await adapter.observe(e.action.resourceKeys);
      if (digest(state) !== e.action.expectedStateDigest) return finish(e, result(e.action, 'conflict', 'state of ' + e.action.resourceKeys.join(', ') + ' changed after the plan was made'));
      onEvent({ type: 'start', actionId: e.id, at: Date.now() });
      const retryable = adapter.idempotent?.[e.action.operation] === true;
      for (let attempt = 0; ; attempt++) {
        try {
          const out = await adapter.apply(e.action, { signal });
          return finish(e, result(e.action, out.status ?? 'changed', out.summary ?? e.action.operation + ' done', out));
        } catch (err) {
          if (err.transient && retryable && attempt < maxRetries && !signal?.aborted && !stopped) continue;
          return finish(e, result(e.action, 'failed', (err.code ? err.code + ': ' : '') + err.message));
        }
      }
    } catch (err) {
      finish(e, result(e.action, 'failed', (err.code ? err.code + ': ' : '') + err.message));
    } finally {
      if (release) await release();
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
