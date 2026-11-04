// Which of a personal repository's tracked environment paths a product snapshot reproduces. Each
// path under configs/ or secrets/ is reproduced (the snapshot tracks it), excluded (a credential,
// key store or identity record, which stays where it is until the person moves it themselves),
// derived (an adapter makes it again on the target, so a copy would carry the source machine), or
// missing, and a missing path names the adapter that should own it: the adapter whose profile files
// declare it, else the registered adapter its folder is named for, else none, which is a gap in the
// registry itself. Nothing is copied: the ledger only classifies.
import { neverSaved } from '../save.mjs';
import { readProfileFiles } from './files.mjs';

export const EXCLUDED_NOTE = "kept in Q until the founder's migration session (task 46)";

export function parityLedger({ personal, snapshot, registry, table = readProfileFiles() }) {
  const inS = new Set(snapshot);
  const declared = new Map();
  for (const [id, v] of Object.entries(table)) for (const e of [...v.files, ...v.dirs]) declared.set(e.repo, id);
  const derived = new Map(Object.values(table).flatMap((v) => (v.derived ?? []).map((d) => [d.repo, d.reason])));
  const ownerOf = (repo) => {
    for (const [prefix, id] of declared) if (repo === prefix || repo.startsWith(prefix + '/')) return { adapter: id, declared: true };
    const folder = repo.split('/')[1];
    const guess = { claude: 'claude-code', ide: 'vscode', shell: 'pwsh', gnupg: 'gpg', omo: 'lazycodex' }[folder] ?? folder;
    return registry.get(guess) ? { adapter: guess, declared: false } : { adapter: null, declared: false, needs: guess };
  };
  const rows = personal.filter((p) => /^(configs|secrets)\//.test(p)).sort().map((repo) => {
    if (inS.has(repo)) return { path: repo, status: 'reproduced' };
    if (repo.startsWith('secrets/') || neverSaved(repo, repo) || /^configs\/gnupg\//.test(repo)) return { path: repo, status: 'excluded', reason: EXCLUDED_NOTE };
    if (derived.has(repo)) return { path: repo, status: 'derived', reason: derived.get(repo) };
    const o = ownerOf(repo);
    const gap = o.adapter ? (o.declared ? o.adapter + ' declares this file, but the snapshot does not hold it; agenv save --select ' + o.adapter + ' adds it when this machine has it' : o.adapter + ' does not declare this file in adapters/profile-files.json') : 'no registered adapter owns ' + o.needs + '; its install, configure and detect cells are unverified until one exists';
    return { path: repo, status: 'missing', adapter: o.adapter, gap };
  });
  // A credential file's name can carry an account (an email in a CLIProxyAPI auth file name), so an
  // excluded file inside a secrets folder is listed as its folder with a count.
  const collapsed = [];
  for (const r of rows) {
    const dir = r.status === 'excluded' && r.path.split('/').length > 2 ? r.path.split('/').slice(0, 2).join('/') + '/' : null;
    const prior = dir && collapsed.find((x) => x.path === dir);
    if (prior) prior.files++;
    else collapsed.push(dir ? { path: dir, status: 'excluded', reason: r.reason, files: 1 } : r);
  }
  rows.splice(0, rows.length, ...collapsed);
  const count = (s) => rows.filter((r) => r.status === s).length;
  return { schemaVersion: 1, rows, totals: { reproduced: count('reproduced'), excluded: count('excluded'), derived: count('derived'), missing: count('missing') }, unexplained: rows.filter((r) => r.status === 'missing' && !r.gap).map((r) => r.path) };
}

