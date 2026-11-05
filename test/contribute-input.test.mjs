import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { run } from '../src/runtime.mjs';

// A malformed contribute request is invalid input (exit 2), never an uncaught error or a draft.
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

test('contribute refuses an unknown --kind and an unreadable --receipt as invalid input', { timeout: 120_000 }, async (t) => {
  const w = world(t);
  const kind = await cli(w, ['contribute', '--adapter', 'codex', '--os', 'windows', '--operation', 'install', '--kind', 'feature', '--json']);
  assert.equal(kind.exit, 2, kind.out);
  assert.match(kind.out, /--kind is one of gap, adapter-change, misconfiguration/);
  writeFileSync(path.join(w.root, 'receipt.json'), 'not json');
  const receipt = await cli(w, ['contribute', '--adapter', 'codex', '--os', 'windows', '--operation', 'install', '--receipt', path.join(w.root, 'receipt.json'), '--json']);
  assert.equal(receipt.exit, 2, receipt.out);
  assert.match(receipt.out, /is not a readable JSON receipt/);
  writeFileSync(path.join(w.root, 'other.json'), '{"model":"x"}');
  const other = await cli(w, ['contribute', '--adapter', 'opencode', '--os', 'windows', '--operation', 'install', '--kind', 'gap', '--receipt', path.join(w.root, 'other.json'), '--json']);
  assert.equal(other.exit, 2, other.out);
  assert.match(other.out, /is not a QA receipt: it has no case, variant, tier, status/);
});

const cli = (w, args) => w.cli(args);
