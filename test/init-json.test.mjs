import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { run } from '../src/runtime.mjs';

// What init tells a person in text it also tells a caller reading --json.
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

test('init reports an existing profile and the tools it could not pin in --json', { timeout: 120_000 }, async (t) => {
  const w = world(t);
  const again = await cli(w, ['init', '--data-root', w.dataRoot, '--json']);
  assert.deepEqual([again.exit, again.json.existing], [0, true]);
  const fresh = await cli(w, ['init', '--data-root', path.join(w.root, 'new'), '--json']);
  assert.deepEqual([fresh.exit, fresh.json.existing, fresh.json.unpinned], [0, false, []]);
});

const cli = (w, args) => w.cli(args);
