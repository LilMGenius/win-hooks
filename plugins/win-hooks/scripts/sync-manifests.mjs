// win-hooks: scripts/sync-manifests.mjs
// package.json owns the product one-liner the README shows under its title. No
// host derives it, so this writes the copy and CI checks that it did not drift.
// win-hooks ships inside the agenv plugin at the repository root, whose
// manifests carry agenv's own version and descriptions.
//
//   node scripts/sync-manifests.mjs           write package.json's one-liner into the README
//   node scripts/sync-manifests.mjs --check   exit 1 if the README disagrees (used by CI)

import { readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const check = process.argv.includes('--check');
const pkg = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8'));

// The README shows the one-liner to humans, as the bold line under the title.
const README_ONE_LINER = /^\*\*(.+)\*\*$/m;

const path = join(ROOT, 'README.md');
const text = readFileSync(path, 'utf8');
const found = text.match(README_ONE_LINER);
if (!found) throw new Error('README.md: no bold one-liner to keep in sync');
if (found[1] === pkg.description) {
  if (check) console.log('the README one-liner is in sync');
} else if (check) {
  console.error('drift: README.md one-liner is ' + JSON.stringify(found[1]) + ', package.json is ' + JSON.stringify(pkg.description));
  process.exit(1);
} else {
  writeFileSync(path, text.replace(README_ONE_LINER, '**' + pkg.description + '**'));
  console.log('synced README.md one-liner');
}
