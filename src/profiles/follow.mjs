// Adopting a catalog profile and following its later revisions. An adoption is a record under the
// state root naming the exact revision (its path and content digest), the permissions and adapters
// the person approved, the follow policy, the resources they chose to keep their own, and what the
// last apply verified. Following never trusts the future: by default an update is shown as a diff and
// waits for review; the compatible-auto policy applies an update on its own only when it asks for
// nothing new, and an update that adds a permission or an adapter always waits for fresh consent. A
// file whose bytes do not match the catalog's digest is refused, a local override is never
// overwritten, and stop-follow holds across restarts because it is written, not remembered.
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { digest, sha256 } from '../canonical.mjs';
import { declarationFor, executorAdapter, planTools } from '../lifecycle.mjs';
import { applyLoad, planLoad } from '../load.mjs';
import { parse } from '../schema.mjs';

export const POLICIES = Object.freeze(['review', 'compatible-auto']);
const ID = /^[a-z0-9][a-z0-9-]{0,63}$/;

export class FollowError extends Error {
  constructor(code, message, exitCode = 2) { super(message); this.code = code; this.exitCode = exitCode; }
}

const fileOf = (stateRoot, id) => {
  if (!ID.test(id)) throw new FollowError('invalid-id', 'not a profile id: ' + id);
  return path.join(stateRoot, 'adoptions', id + '.json');
};

export function readAdoption(stateRoot, id) {
  const f = fileOf(stateRoot, id);
  return existsSync(f) ? JSON.parse(readFileSync(f, 'utf8')) : null;
}

function writeAdoption(stateRoot, record) {
  const f = fileOf(stateRoot, record.id);
  mkdirSync(path.dirname(f), { recursive: true });
  writeFileSync(f + '.tmp', JSON.stringify(record, null, 2) + '\n');
  renameSync(f + '.tmp', f);
  return record;
}

// The profile bytes a catalog entry names, refused when they do not match its recorded digest.
export function readRevision(root, entry) {
  const bytes = readFileSync(path.join(root, entry.revision.path));
  if (sha256(bytes) !== entry.revision.digest) throw new FollowError('digest-mismatch', entry.id + ': the profile file does not match the digest the catalog records; nothing was applied', 4);
  return { bytes, profile: parse('profile', JSON.parse(bytes.toString('utf8'))) };
}

// What changed between two revisions, and whether it widens what the person approved.
export function diffProfiles(from, to) {
  const was = new Map((from?.tools ?? []).map((t) => [t.id, t.version]));
  const now = new Map(to.tools.map((t) => [t.id, t.version]));
  const tools = {
    added: [...now.keys()].filter((id) => !was.has(id)).sort(),
    removed: [...was.keys()].filter((id) => !now.has(id)).sort(),
    changed: [...now].filter(([id, v]) => was.has(id) && was.get(id) !== v).map(([id, v]) => ({ id, from: was.get(id), to: v })).sort((a, b) => a.id.localeCompare(b.id)),
  };
  const ids = new Set([...Object.keys(from?.settings ?? {}), ...Object.keys(to.settings)]);
  const settings = [...ids].filter((id) => digest(from?.settings?.[id] ?? null) !== digest(to.settings[id] ?? null)).sort();
  const before = new Set(from?.permissions ?? []);
  const permissions = { added: to.permissions.filter((p) => !before.has(p)).sort(), removed: [...before].filter((p) => !to.permissions.includes(p)).sort() };
  const scopeExpands = permissions.added.length > 0 || tools.added.length > 0;
  return { tools, settings, permissions, scopeExpands, empty: !tools.added.length && !tools.removed.length && !tools.changed.length && !settings.length && !permissions.added.length && !permissions.removed.length };
}

// Where an adoption stands against the catalog now. Pure: it reads and changes nothing. stale
// lists the tools a newer revision touches, which markStale records.
export function followStatus({ stateRoot, root, entry }) {
  const adoption = readAdoption(stateRoot, entry.id);
  if (!adoption) return { status: 'not-adopted', id: entry.id };
  if (!adoption.following) return { status: 'stopped', id: entry.id, adoption };
  if (adoption.revision.digest === entry.revision.digest) return { status: 'current', id: entry.id, adoption };
  const { profile } = readRevision(root, entry);
  const diff = diffProfiles(adoption.profile, profile);
  const stale = [...new Set([...diff.tools.added, ...diff.tools.changed.map((c) => c.id), ...diff.settings])].sort();
  const needsConsent = adoption.policy !== 'compatible-auto' || diff.scopeExpands;
  return { status: 'update-available', id: entry.id, from: adoption.revision, to: entry.revision, diff, stale, needsConsent, reason: diff.scopeExpands ? 'the update asks for ' + [...diff.permissions.added.map((p) => 'permission ' + p), ...diff.tools.added.map((t) => 'adapter ' + t)].join(', ') + ', which needs your approval' : needsConsent ? 'updates wait for your review under the review policy' : 'compatible with what you approved', adoption };
}

// Records that a newer revision touches these tools, so their earlier verification no longer
// counts; written, so it survives a restart. Called by a command, never by a read.
export function markStale(stateRoot, id, tools) {
  const a = readAdoption(stateRoot, id);
  if (!a) throw new FollowError('not-adopted', id + ' is not adopted on this machine');
  const verification = { ...a.verification };
  for (const t of tools) if (verification[t]) verification[t] = 'stale';
  return writeAdoption(stateRoot, { ...a, verification });
}

// The plan to bring this machine to a revision, keeping the person's own resources. Its approval
// digest names the plan, the revision and the permissions together, so approving one never
// approves another.
export async function planAdoption({ root, entry, registry, support, ctx, stateRoot }) {
  const { profile } = readRevision(root, entry);
  const adoption = readAdoption(stateRoot, entry.id);
  const overrides = adoption?.overrides ?? [];
  const full = { files: [], dirs: [], ...profile };
  const toolPlan = await planTools({ registry, profile: full, inventory: null, ctx });
  // A setting the person changed since the adopted revision wrote it is theirs: when the machine
  // holds neither the adopted value nor the new one, the update's configure is a conflict naming
  // how to keep it, and nothing overwrites it. A setting kept with --keep is preserved instead.
  for (const t of toolPlan) {
    const prev = adoption?.profile?.settings?.[t.id];
    if (t.operation !== 'configure' || !prev || digest(prev) === digest(t.inputs) || overrides.includes('config:' + t.id + '/settings')) continue;
    const decl = declarationFor(registry.get(t.id), 'configure', ctx.platform);
    let seen;
    try { seen = await registry.get(t.id).detect(ctx); }
    catch (e) { t.preflight = { ...(t.preflight ?? {}), status: 'blocked', blocked: { status: 'failed', code: 'probe-failed', reason: 'could not read ' + t.id + ' to tell whether its settings were changed here: ' + e.message } }; continue; }
    if (!seen?.installed || typeof decl.satisfied !== 'function' || (await decl.satisfied(seen, { ...prev, version: t.version }, ctx))) continue;
    t.preflight = { ...(t.preflight ?? {}), status: 'blocked', blocked: { status: 'conflict', code: 'local-edit', reason: t.id + ' settings were changed on this machine after this profile set them; keep yours with agenv follow --profile ' + entry.id + ' --keep config:' + t.id + '/settings, or set them back to take the update' } };
  }
  const planned = planLoad({ dataRoot: root, profile: full, home: ctx.home, platform: ctx.platform, arch: ctx.arch, toolPlan, support, overrides });
  const consent = digest({ plan: planned.digest, revision: entry.revision, permissions: profile.permissions });
  return { profile, planned, consent, preserved: planned.plan.preserved, diff: diffProfiles(adoption?.profile ?? null, profile) };
}

// Applies an approved adoption plan and records the adoption. policy is kept from an existing
// adoption unless given.
export async function applyAdoption({ entry, adoptionPlan, approval, registry, ctx, stateRoot, journal, policy, signal }) {
  if (approval !== adoptionPlan.consent) throw new FollowError('approval-mismatch', 'approval does not name this adoption plan; the current one is ' + adoptionPlan.consent, 3);
  const adapters = Object.fromEntries(registry.ids().filter((id) => registry.get(id).lifecycle).map((id) => [id, executorAdapter(registry.get(id), ctx)]));
  const run = await applyLoad({ planned: adoptionPlan.planned, approval: adoptionPlan.planned.digest, stateRoot, journal, adapters, signal });
  const prior = readAdoption(stateRoot, entry.id);
  const verification = { ...(prior?.verification ?? {}) };
  for (const t of adoptionPlan.profile.tools) verification[t.id] = 'current';
  const byAdapter = new Map();
  for (const [i, a] of adoptionPlan.planned.plan.actions.entries()) byAdapter.set(a.action.adapterId, [...(byAdapter.get(a.action.adapterId) ?? []), run.results[i]?.status]);
  for (const [id, statuses] of byAdapter) verification[id] = statuses.every((s) => ['changed', 'satisfied'].includes(s)) ? 'current' : 'failed';
  const ok = run.exitCode === 0;
  const record = ok ? writeAdoption(stateRoot, { schemaVersion: 1, id: entry.id, revision: entry.revision, profile: adoptionPlan.profile, permissions: adoptionPlan.profile.permissions, adapters: adoptionPlan.profile.tools.map((t) => t.id), policy: policy ?? prior?.policy ?? 'review', following: prior?.following ?? true, overrides: prior?.overrides ?? [], verification, appliedRunId: run.runId }) : prior;
  return { run, adoption: record };
}

export function setFollow(stateRoot, id, { following, policy, override } = {}) {
  const a = readAdoption(stateRoot, id);
  if (!a) throw new FollowError('not-adopted', id + ' is not adopted on this machine');
  if (policy !== undefined && !POLICIES.includes(policy)) throw new FollowError('invalid-policy', 'policy is one of ' + POLICIES.join(', '));
  return writeAdoption(stateRoot, { ...a, ...(following !== undefined ? { following } : {}), ...(policy !== undefined ? { policy } : {}), ...(override ? { overrides: [...new Set([...a.overrides, override])].sort() } : {}) });
}

