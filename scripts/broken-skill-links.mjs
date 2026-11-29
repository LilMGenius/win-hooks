#!/usr/bin/env node
// Finds the links in the skill folders a host loads from whose target no longer exists: a skill that vanished with a deleted checkout while
// every check of the declared sources stayed green. Read-only. The default folders are the three a coding agent reads skills from.
//   node scripts/broken-skill-links.mjs [<skill folder>...]
import { existsSync, lstatSync, readdirSync, readlinkSync, realpathSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const defaultRoots = (home = os.homedir()) => [path.join(home, '.agents', 'skills'), path.join(home, '.claude', 'skills'), path.join(home, '.codex', 'skills')];

// { root, link, target } for each entry of each existing root that is a link (symbolic link or junction) to something that is not there.
export function brokenLinks(roots) {
  const found = [];
  for (const root of roots) {
    let names;
    try { names = readdirSync(root); } catch { continue; }
    for (const name of names) {
      const link = path.join(root, name);
      let stat;
      try { stat = lstatSync(link); } catch { continue; }
      if (!stat.isSymbolicLink() || existsSync(link)) continue;
      let target = null;
      try { target = readlinkSync(link); } catch { /* an unreadable link is still reported */ }
      found.push({ root, link, target });
    }
  }
  return found;
}

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const roots = process.argv.length > 2 ? process.argv.slice(2) : defaultRoots();
  const found = brokenLinks(roots);
  for (const f of found) console.log(f.link + ' points at ' + (f.target ?? 'an unreadable target') + ', which is gone; relink it to its checkout or delete the link');
  console.log(found.length ? found.length + ' broken skill link' + (found.length === 1 ? '' : 's') : 'no broken skill links in ' + roots.length + ' folders');
  process.exitCode = found.length ? 1 : 0;
}
