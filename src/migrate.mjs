// Moving local state from an older product root to the current one. The privacy setting moves
// as it was (a disabled collection policy stays disabled, a missing one is disabled), pending
// work and the operation journal move with it, and anything the new root already holds wins, so
// running it twice changes nothing.
import { copyFileSync, existsSync, mkdirSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { readPolicy, writePolicy } from './collect.mjs';

// Copies each file the target lacks and returns how many it copied.
function copyMissing(from, to) {
  let copied = 0;
  for (const e of readdirSync(from, { withFileTypes: true })) {
    const src = path.join(from, e.name);
    const dst = path.join(to, e.name);
    if (e.isDirectory()) { mkdirSync(dst, { recursive: true }); copied += copyMissing(src, dst); }
    else if (e.isFile() && !existsSync(dst)) { mkdirSync(to, { recursive: true }); copyFileSync(src, dst); copied++; }
  }
  return copied;
}

export async function migrateStateRoot({ from, to }) {
  const moved = [];
  if (!existsSync(from)) return { status: 'satisfied', moved };
  mkdirSync(to, { recursive: true });
  if (!existsSync(path.join(to, 'policy.json'))) {
    await writePolicy(to, await readPolicy(from));
    moved.push('policy.json');
  }
  for (const sub of ['pending', 'rollback']) {
    if (existsSync(path.join(from, sub)) && copyMissing(path.join(from, sub), path.join(to, sub)) > 0) moved.push(sub);
  }
  const ops = path.join('journal', 'operations.jsonl');
  if (existsSync(path.join(from, ops)) && !existsSync(path.join(to, ops))) {
    mkdirSync(path.join(to, 'journal'), { recursive: true });
    copyFileSync(path.join(from, ops), path.join(to, ops));
    moved.push(ops);
  }
  return { status: moved.length ? 'changed' : 'satisfied', moved };
}
