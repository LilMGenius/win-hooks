// Turning what agenv found into a contribution someone else can act on, without anything leaving
// the machine on its own. A finding is routed by what it is: a local misconfiguration goes to
// agenv doctor and never becomes a report; an adapter change backed by a passing receipt becomes a
// pull request draft; a gap without enough evidence becomes an issue draft. The owner comes from
// the registry and the catalog, and a capability no one owns is refused rather than guessed. One
// draft exists per duplicate key (target repository + capability or profile id + OS + operation).
// Every draft is redacted, scanned for private data and kept as a pending item: nothing is sent
// until the person approves the exact preview digest, and a withdrawn draft is never sent later.
import { canonical, digest } from './canonical.mjs';
import { redact } from './redact.mjs';
import { parse } from './schema.mjs';
import { scanPublic } from './profiles/export.mjs';
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import path from 'node:path';

export const PRODUCT_REPO = 'LilMGenius/show-me-the-env';
const OS = ['windows', 'macos', 'linux'];

export class ContributeError extends Error {
  constructor(code, message) { super(message); this.code = code; this.exitCode = 2; }
}

// Who owns a capability: a registered adapter and a catalog profile both live in the product
// repository; anything else has no known owner.
export function ownerOf({ adapterId, profileId }, { registry, catalogIds = [] }) {
  if (adapterId && registry.get(adapterId)) return PRODUCT_REPO;
  if (profileId && catalogIds.includes(profileId)) return PRODUCT_REPO;
  return null;
}

export const duplicateKey = ({ target, capability, os, operation }) => [target, capability, os, operation].join(' ');

const passing = (r) => r?.status === 'pass' && ['F', 'G'].includes(r.tier) && r.variant === 'happy';

// finding: { kind: 'misconfiguration' | 'adapter-change' | 'gap', adapterId? | profileId?, os,
//   operation, summary, receipts: [qa receipt], revision: commit the evidence was taken at,
//   profile?: a proposed public profile }. Returns the routed draft or the doctor referral.
export function draftContribution(finding, { registry, catalogIds = [], home, existing = [] }) {
  if (finding.kind === 'misconfiguration') return { kind: 'doctor', reason: 'this is a setting on this machine, not a defect in agenv or an adapter; run agenv doctor for the fix', next: ['agenv', 'doctor'] };
  if (!OS.includes(finding.os)) throw new ContributeError('invalid-finding', 'os is one of ' + OS.join(', '));
  if (!/^[a-z]+$/.test(finding.operation ?? '')) throw new ContributeError('invalid-finding', 'a finding names its operation');
  const target = ownerOf(finding, { registry, catalogIds });
  if (!target) throw new ContributeError('unknown-owner', 'no repository owns ' + (finding.adapterId ?? finding.profileId ?? 'this capability') + '; agenv does not guess where to send it');
  if (finding.profile) {
    try { parse('profile', finding.profile); } catch (e) { throw new ContributeError('invalid-profile', 'the proposed profile fails the public schema (hooks, commands and credentials are refused): ' + e.message); }
  }
  const capability = finding.adapterId ?? finding.profileId;
  const key = duplicateKey({ target, capability, os: finding.os, operation: finding.operation });
  const clash = existing.find((e) => e.duplicateKey === key && e.state !== 'withdrawn');
  if (clash) throw new ContributeError('duplicate', 'a contribution for ' + key + ' already exists (' + (clash.ref ?? clash.id) + ')');
  const receipts = (finding.receipts ?? []).map((r) => ({ case: r.case, variant: r.variant, tier: r.tier, status: r.status, // A base snapshot is named by its first 8 hex digits: enough to match a receipt, and a full
  // GUID reads as an account id to the private-data scan.
  guest: r.guest ? { name: r.guest.guestName, build: r.guest.guestBuild, snapshot: String(r.guest.snapshotId ?? '').slice(0, 8) } : null, failed: r.observedFailures ?? [] }));
  const verified = finding.kind === 'adapter-change' && finding.revision && receipts.some(passing) && receipts.every((r) => r.variant !== 'failure' || r.status === 'fail');
  const kind = verified ? 'pull-request' : 'issue';
  const evidence = redact({ summary: finding.summary ?? '', revision: finding.revision ?? null, receipts, ...(finding.profile ? { profile: finding.profile } : {}) }, home);
  const leaks = scanPublic(evidence);
  if (leaks.length) throw new ContributeError('private-data', 'the draft would carry ' + leaks.map((l) => l.kind + ' at ' + l.at).join(', ') + '; it was not written');
  const title = (kind === 'pull-request' ? 'feat(' + capability + '): ' : 'gap(' + capability + '): ') + finding.operation + ' on ' + finding.os;
  const body = [
    kind === 'pull-request' ? '## What this changes' : '## What is missing',
    evidence.summary || '(no summary)',
    '',
    '## Evidence',
    'Tested at ' + (evidence.revision ?? 'no recorded revision') + '.',
    ...evidence.receipts.map((r) => '- ' + r.case + ' ' + r.variant + ' tier ' + r.tier + ': ' + r.status + (r.guest ? ' on ' + r.guest.name + ' ' + r.guest.build + ' (base ' + r.guest.snapshot + ')' : '') + (r.failed.length ? ' - failed: ' + r.failed.join(', ') : '')),
    ...(kind === 'issue' ? ['', 'Not a pull request: ' + (finding.kind === 'adapter-change' ? 'no passing happy receipt with a failing planted defect was attached' : 'this reports a gap rather than a tested change') + '.'] : []),
    '',
    'Duplicate key: ' + key,
  ].join('\n');
  const draft = { kind, target, duplicateKey: key, title, body, evidence };
  return { ...draft, preview: digest(draft) };
}

// Drafts wait as pending items; the person sees the preview and approves that digest. submit is
// the only way anything leaves, and a local stub stands in for it in tests.
const dir = (stateRoot) => path.join(stateRoot, 'contributions');
const fileOf = (stateRoot, id) => path.join(dir(stateRoot), id + '.json');
export const draftId = (draft) => 'c-' + draft.preview.slice(0, 16);

export function saveDraft(stateRoot, draft) {
  const id = draftId(draft);
  const f = fileOf(stateRoot, id);
  if (existsSync(f)) {
    const prior = JSON.parse(readFileSync(f, 'utf8'));
    if (prior.state === 'withdrawn') return { ...prior, refused: 'withdrawn' };
    return prior;
  }
  mkdirSync(dir(stateRoot), { recursive: true });
  const item = { schemaVersion: 1, id, state: 'pending', draft };
  writeFileSync(f + '.tmp', canonical(item));
  renameSync(f + '.tmp', f);
  return item;
}

export function listDrafts(stateRoot) {
  if (!existsSync(dir(stateRoot))) return [];
  return readdirSync(dir(stateRoot)).filter((n) => n.endsWith('.json')).sort().map((n) => JSON.parse(readFileSync(path.join(dir(stateRoot), n), 'utf8'))).map((i) => ({ id: i.id, state: i.state, duplicateKey: i.draft.duplicateKey, kind: i.draft.kind, ref: i.ref ?? null }));
}

function update(stateRoot, id, change) {
  const f = fileOf(stateRoot, id);
  if (!existsSync(f)) throw new ContributeError('no-draft', 'no contribution draft ' + id);
  const item = { ...JSON.parse(readFileSync(f, 'utf8')), ...change };
  writeFileSync(f + '.tmp', canonical(item));
  renameSync(f + '.tmp', f);
  return item;
}

export function withdrawDraft(stateRoot, id) { return update(stateRoot, id, { state: 'withdrawn' }); }

// The stored item { id, state, draft, ref? } for a screen that shows the redacted draft, or null.
export function readDraft(stateRoot, id) {
  if (!/^c-[0-9a-f]{16}$/.test(id)) throw new ContributeError('no-draft', 'not a draft id: ' + id);
  const f = fileOf(stateRoot, id);
  return existsSync(f) ? JSON.parse(readFileSync(f, 'utf8')) : null;
}

export async function submitDraft(stateRoot, id, { approval, submit }) {
  const f = fileOf(stateRoot, id);
  if (!existsSync(f)) throw new ContributeError('no-draft', 'no contribution draft ' + id);
  const item = JSON.parse(readFileSync(f, 'utf8'));
  if (item.state === 'withdrawn') return { status: 'conflict', reason: 'withdrawn; it will not be sent' };
  if (item.state === 'submitted') return { status: 'satisfied', reason: 'already sent as ' + item.ref };
  if (approval !== item.draft.preview) return { status: 'needs-consent', reason: 'approval does not name this preview; it is ' + item.draft.preview };
  const ref = await submit({ target: item.draft.target, kind: item.draft.kind, title: item.draft.title, body: item.draft.body });
  update(stateRoot, id, { state: 'submitted', ref });
  return { status: 'changed', ref };
}


