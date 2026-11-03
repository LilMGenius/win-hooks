// Work that waits for a person or a later run: a save that has been prepared but not published.
// Each item is a file under the state root, so it outlives the process, the UI and any number of
// scheduled runs until it is completed or withdrawn. A later scan adds records beside the ones
// already waiting instead of replacing them, a selection made against an older set is a
// conflict the caller refreshes, and a withdrawn item stays withdrawn: retrying never publishes it.
import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { digest } from './canonical.mjs';

const dirOf = (stateRoot) => path.join(stateRoot, 'pending');
const fileOf = (stateRoot, id) => path.join(dirOf(stateRoot), id + '.json');
const ID = /^[a-z0-9][a-z0-9-]{0,63}$/;

function read(stateRoot, id) {
  const f = fileOf(stateRoot, id);
  return existsSync(f) ? JSON.parse(readFileSync(f, 'utf8')) : null;
}

function write(stateRoot, item) {
  mkdirSync(dirOf(stateRoot), { recursive: true });
  const f = fileOf(stateRoot, item.id);
  writeFileSync(f + '.tmp', JSON.stringify(item, null, 2) + '\n');
  renameSync(f + '.tmp', f);
  return item;
}

const recordsDigest = (records) => digest(Object.keys(records).sort().map((k) => [k, records[k]]));

export function addRecords(stateRoot, id, records) {
  if (!ID.test(id)) throw new Error('pending id is not a lowercase identifier: ' + id);
  const item = read(stateRoot, id) ?? { schemaVersion: 1, id, state: 'pending', records: {} };
  if (item.state === 'withdrawn') return { ...item, refused: 'withdrawn' };
  for (const r of records) if (!(r.identity in item.records)) item.records[r.identity] = r;
  item.selection = recordsDigest(item.records);
  return write(stateRoot, item);
}

export function listPending(stateRoot) {
  if (!existsSync(dirOf(stateRoot))) return [];
  return readdirSync(dirOf(stateRoot)).filter((f) => f.endsWith('.json')).sort().map((f) => JSON.parse(readFileSync(path.join(dirOf(stateRoot), f), 'utf8'))).filter((i) => i.state === 'pending');
}

export function complete(stateRoot, id, selection) {
  const item = read(stateRoot, id);
  if (!item) return { status: 'failed', reason: 'no pending item ' + id };
  if (item.state === 'withdrawn') return { status: 'conflict', reason: 'withdrawn; it will not be published' };
  if (item.state === 'completed') return { status: 'satisfied', reason: 'already completed' };
  if (selection !== item.selection) return { status: 'conflict', reason: 'the pending set changed; refresh the selection', current: item.selection };
  write(stateRoot, { ...item, state: 'completed' });
  return { status: 'changed' };
}

export function withdraw(stateRoot, id) {
  const item = read(stateRoot, id) ?? { schemaVersion: 1, id, records: {} };
  return write(stateRoot, { ...item, state: 'withdrawn' });
}
