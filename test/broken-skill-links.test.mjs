import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { brokenLinks } from '../scripts/broken-skill-links.mjs';

// A skill folder a host loads from is a link to a checkout. When that checkout is deleted the link stays and the skill silently vanishes
// while every check that only reads the declared sources stays green. This finds each link in the skill folders whose target is gone.
function world(t) {
  const base = mkdtempSync(path.join(os.tmpdir(), 'agenv-skilllinks-'));
  t.after(() => rmSync(base, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }));
  return base;
}
const link = (target, at) => symlinkSync(target, at, 'junction');

test('a link whose target is gone is reported, a link to a living folder and a real folder are not, and a missing root is skipped', (t) => {
  const base = world(t);
  const root = path.join(base, 'skills');
  mkdirSync(root);
  const alive = path.join(base, 'checkout-alive');
  const doomed = path.join(base, 'checkout-doomed');
  mkdirSync(alive);
  mkdirSync(doomed);
  mkdirSync(path.join(root, 'plain-folder'));
  writeFileSync(path.join(root, 'a-file.txt'), 'x');
  link(alive, path.join(root, 'good-link'));
  link(doomed, path.join(root, 'bad-link'));
  rmSync(doomed, { recursive: true, force: true });
  const found = brokenLinks([root, path.join(base, 'no-such-root')]);
  assert.deepEqual(found.map((f) => path.basename(f.link)), ['bad-link']);
  assert.equal(found[0].root, root);
});
