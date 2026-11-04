import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { withTools, writeProfile } from '../src/commands/init.mjs';

// Found by p_qa_lab on the clean Ubuntu guest: init --select codex on a machine without codex wrote
// {"id":"codex"}, and a later load could not install it (unpinned, exit 5).
test('a new profile pins a selected tool that is not installed at the version agenv names for it', (t) => {
  const dataRoot = mkdtempSync(path.join(os.tmpdir(), 'agenv-init-'));
  t.after(() => rmSync(dataRoot, { recursive: true, force: true }));
  writeProfile({ dataRoot, select: ['codex', 'pwsh'], inventory: { tools: [{ id: 'codex', installed: false }, { id: 'pwsh', installed: false }] }, env: {}, home: os.tmpdir(), defaultVersion: (id) => ({ codex: '0.166.0' })[id] ?? null });
  assert.deepEqual(JSON.parse(readFileSync(path.join(dataRoot, 'manifest.json'), 'utf8')).tools, [{ id: 'codex', version: '0.166.0' }, { id: 'pwsh' }]);
});

// A profile made before an adapter existed can take that tool later: save --select adds the tool
// at the version this machine runs (when agenv can install it) and the settings files its adapter
// owns, keeping everything the manifest already holds.
test('selecting tools into an existing profile adds them and their settings files, and keeps the rest', () => {
  const manifest = { files: [{ repo: 'configs/codex/config.toml', live: '{HOME}/.codex/config.toml', rewritePaths: true, optional: true }], dirs: [], tools: [{ id: 'codex', version: '0.166.0' }], env: { X: '1' }, npmGlobals: ['a@1.0.0'] };
  const inventory = { tools: [{ id: 'gemini', installed: true, route: { version: '0.66.0' } }, { id: 'wsl', installed: true, route: { version: '2.6.1' } }, { id: 'codex', installed: true, route: { version: '0.170.0' } }] };
  const out = withTools(manifest, ['gemini', 'wsl', 'codex'], inventory, (id) => id !== 'wsl');
  assert.deepEqual(out.tools, [{ id: 'codex', version: '0.166.0' }, { id: 'gemini', version: '0.66.0' }], 'a pinned tool keeps its pin; a tool agenv cannot install brings only its files');
  const repos = out.files.map((f) => f.repo);
  for (const r of ['configs/codex/config.toml', 'configs/gemini/settings.json', 'configs/wsl/.wslconfig']) assert.ok(repos.includes(r), r);
  assert.equal(repos.filter((r) => r === 'configs/codex/config.toml').length, 1, 'an entry the manifest holds is kept once');
  assert.deepEqual([out.env, out.npmGlobals], [{ X: '1' }, ['a@1.0.0']]);
  const absent = withTools(manifest, ['gemini'], { tools: [{ id: 'gemini', installed: false }] }, () => true);
  assert.deepEqual([absent.tools.map((t) => t.id), absent.files.some((f) => f.repo === 'configs/gemini/settings.json')], [['codex'], true], 'a tool not installed here brings only its settings files');
});
