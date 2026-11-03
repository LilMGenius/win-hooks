// Owned writes: the only way agenv changes a file it does not own outright. Before writing it
// records an intent naming the run, the action, the file's current digest and the digest it will
// have afterwards, keeps a copy of the original under the state root, then replaces the file
// atomically and records a receipt. Rollback copies are never pruned here.
// Rollback restores a file only while it still holds exactly what agenv wrote; anything a person
// changed since is a conflict and both the person's file and the rollback copy stay. Resume after
// an interruption checks postconditions instead of writing again: a file already holding the
// intended bytes gets its receipt, an untouched file may be written, anything else is a conflict.
import { createHash, randomUUID } from 'node:crypto';
import { copyFileSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { sha256 } from './canonical.mjs';

export const fileDigest = (file) => (existsSync(file) ? createHash('sha256').update(readFileSync(file)).digest('hex') : null);

function store(stateRoot, runId) {
  const dir = path.join(stateRoot, 'rollback', runId);
  mkdirSync(dir, { recursive: true });
  return dir;
}

export function recordIntent({ journal, stateRoot, runId, actionId, resourceKey, file, bytes }) {
  const before = fileDigest(file);
  const copy = before === null ? null : path.join(store(stateRoot, runId), sha256(resourceKey));
  if (copy && !existsSync(copy)) copyFileSync(file, copy);
  const intent = { type: 'intent', runId, actionId, resourceKey, file, before, after: sha256(bytes), copy };
  journal.operation(intent);
  return intent;
}

export function writeAtomic(file, bytes) {
  mkdirSync(path.dirname(file), { recursive: true });
  const temp = file + '.agenv-' + randomUUID();
  writeFileSync(temp, bytes);
  renameSync(temp, file);
}

export function ownedWrite({ journal, stateRoot, runId, actionId, resourceKey, file, bytes }) {
  const intent = recordIntent({ journal, stateRoot, runId, actionId, resourceKey, file, bytes });
  if (intent.before === intent.after) {
    journal.operation({ type: 'receipt', runId, actionId, resourceKey, status: 'satisfied', after: intent.after });
    return { status: 'satisfied', intent };
  }
  writeAtomic(file, bytes);
  journal.operation({ type: 'receipt', runId, actionId, resourceKey, status: 'changed', after: fileDigest(file) });
  return { status: 'changed', intent };
}

function runState(journal, runId) {
  const intents = new Map();
  const receipts = new Map();
  const rolled = new Set();
  for (const e of journal.operations()) {
    if (e.runId !== runId) continue;
    const k = e.actionId + '\0' + e.resourceKey;
    if (e.type === 'intent' && !intents.has(k)) intents.set(k, e);
    if (e.type === 'receipt') receipts.set(k, e);
    if (e.type === 'rollback' && e.status === 'restored') rolled.add(k);
  }
  return { intents, receipts, rolled };
}

// Settles every intent of a run that has no receipt. "write" means the file is untouched and
// the caller may perform the write; nothing here writes the target.
export function resume({ journal, runId }) {
  const { intents, receipts } = runState(journal, runId);
  const out = [];
  for (const [k, intent] of intents) {
    if (receipts.has(k)) { out.push({ resourceKey: intent.resourceKey, actionId: intent.actionId, status: 'satisfied', reason: 'receipt recorded' }); continue; }
    const now = fileDigest(intent.file);
    if (now === intent.after) {
      journal.operation({ type: 'receipt', runId, actionId: intent.actionId, resourceKey: intent.resourceKey, status: 'satisfied', after: now, resumed: true });
      out.push({ resourceKey: intent.resourceKey, actionId: intent.actionId, status: 'satisfied', reason: 'postcondition already holds' });
    } else if (now === intent.before) out.push({ resourceKey: intent.resourceKey, actionId: intent.actionId, status: 'write', reason: 'not written yet' });
    else out.push({ resourceKey: intent.resourceKey, actionId: intent.actionId, status: 'conflict', reason: 'changed by someone else since the intent' });
  }
  return out;
}

export function rollback({ journal, runId }) {
  const { intents, receipts, rolled } = runState(journal, runId);
  const out = [];
  for (const [k, intent] of [...intents].reverse()) {
    if (rolled.has(k)) { out.push({ resourceKey: intent.resourceKey, status: 'satisfied', reason: 'already restored' }); continue; }
    const receipt = receipts.get(k);
    const now = fileDigest(intent.file);
    const owned = receipt ? receipt.after : intent.after;
    if (now !== owned && now !== intent.before) {
      journal.operation({ type: 'rollback', runId, actionId: intent.actionId, resourceKey: intent.resourceKey, status: 'conflict' });
      out.push({ resourceKey: intent.resourceKey, status: 'conflict', reason: 'changed since agenv wrote it; kept, with the rollback copy', copy: intent.copy });
      continue;
    }
    if (now !== intent.before) {
      if (intent.before === null) rmSync(intent.file, { force: true });
      else writeAtomic(intent.file, readFileSync(intent.copy));
    }
    journal.operation({ type: 'rollback', runId, actionId: intent.actionId, resourceKey: intent.resourceKey, status: 'restored' });
    out.push({ resourceKey: intent.resourceKey, status: 'changed', reason: intent.before === null ? 'removed the file agenv created' : 'restored the original' });
  }
  return out;
}
