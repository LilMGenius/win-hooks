// The settings files each adapter owns (adapters/profile-files.json), as profile manifest entries.
// A secret file must sit under secrets/, the prefix save and load already keep out unless the person
// includes secrets, so the table cannot mark a credential as an ordinary file.
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const TABLE = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', '..', 'adapters', 'profile-files.json');

export function readProfileFiles(file = TABLE) {
  const t = JSON.parse(readFileSync(file, 'utf8'));
  for (const [id, v] of Object.entries(t.adapters)) for (const e of [...v.files, ...v.dirs]) {
    if (Boolean(e.secret) !== e.repo.startsWith('secrets/')) throw new Error(id + ': ' + e.repo + ' must sit under secrets/ exactly when it is a secret');
    if (!/^(configs|secrets)\/[A-Za-z0-9._/-]+$/.test(e.repo) || e.repo.includes('..')) throw new Error(id + ': not a profile path: ' + e.repo);
    if (!/^\{(HOME|CLI_PROXY_API_HOME)\}\//.test(e.live)) throw new Error(id + ': a live path starts at {HOME} or {CLI_PROXY_API_HOME}: ' + e.live);
  }
  return t.adapters;
}

// The files and dirs a profile selecting these tools captures; the secret flag stays implied by
// the secrets/ prefix, as the profile manifest carries it.
export function profileEntries(ids, table = readProfileFiles()) {
  const strip = ({ secret, ...e }) => e;
  const files = [];
  const dirs = [];
  for (const id of [...new Set(ids)].sort()) for (const k of ['files', 'dirs']) for (const e of table[id]?.[k] ?? []) (k === 'files' ? files : dirs).push(strip(e));
  return { files: files.sort((a, b) => a.repo.localeCompare(b.repo)), dirs: dirs.sort((a, b) => a.repo.localeCompare(b.repo)) };
}

