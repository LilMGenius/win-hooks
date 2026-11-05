import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { run } from '../src/runtime.mjs';

// What a command prints as its next step is a command that works when pasted, and what it tells a
// person in text it also tells a caller reading --json.
const bin = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'bin', 'agenv.mjs');

function world(t) {
  const root = mkdtempSync(path.join(os.tmpdir(), 'agenv-next-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const home = path.join(root, 'home');
  const dataRoot = path.join(root, 'my env');
  mkdirSync(path.join(home, '.tool'), { recursive: true });
  mkdirSync(dataRoot, { recursive: true });
  writeFileSync(path.join(home, '.tool/settings.json'), '{"a":1}');
  writeFileSync(path.join(dataRoot, 'manifest.json'), JSON.stringify({ files: [{ repo: 'configs/tool/settings.json', live: '{HOME}/.tool/settings.json' }], dirs: [] }));
  const env = { ...process.env, HOME: home, USERPROFILE: home, AGENV_STATE_ROOT: path.join(root, 'state') };
  delete env.AGENV_DATA_ROOT;
  const cli = async (args) => {
    const r = await run({ executable: process.execPath, args: [bin, ...args], env, timeoutMs: 120_000 });
    let json = null;
    try { json = JSON.parse(r.stdout.text); } catch {}
    return { exit: r.exit, out: r.stdout.text + r.stderr.text, json };
  };
  return { root, home, dataRoot, cli };
}

test('save and load name the rerun with every flag the preview used, and that rerun is approved', { timeout: 120_000 }, async (t) => {
  const w = world(t);
  const saved = await cli(w, ['save', '--data-root', w.dataRoot, '--json']);
  assert.equal(saved.exit, 3);
  assert.deepEqual(saved.json.next, ['agenv', 'save', '--data-root', w.dataRoot, '--approve', saved.json.preview.digest]);
  const done = await cli(w, saved.json.next.slice(1));
  assert.equal(done.exit, 0, done.out);
  writeFileSync(path.join(w.home, '.tool/settings.json'), '{"a":2}');
  const planned = await cli(w, ['load', '--data-root', w.dataRoot, '--include-secrets', '--json']);
  assert.equal(planned.exit, 3);
  assert.deepEqual(planned.json.next, ['agenv', 'load', '--data-root', w.dataRoot, '--include-secrets', '--approve', planned.json.plan.digest]);
  const text = await cli(w, ['load', '--data-root', w.dataRoot, '--include-secrets']);
  assert.ok(text.out.includes('agenv load --data-root "' + w.dataRoot + '" --include-secrets --approve '), text.out);
  assert.equal((await cli(w, planned.json.next.slice(1))).exit, 0);
});

const cli = (w, args) => w.cli(args);
