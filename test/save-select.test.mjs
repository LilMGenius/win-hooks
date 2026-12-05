import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { layoutFor } from '../adapters/cli-proxy-api/adapter.mjs';
import { withTools, writeProfile } from '../src/commands/init.mjs';
import { save } from '../src/commands/save.mjs';
import { EXIT } from '../src/schema.mjs';
import { fakeCommand } from './fixtures/fake-manager.mjs';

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

function saveFixture(t) {
  const root = mkdtempSync(path.join(os.tmpdir(), 'agenv-save-pins-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const home = path.join(root, 'home');
  const dataRoot = path.join(root, 'profile');
  const bin = path.join(root, 'bin');
  for (const dir of [home, dataRoot, bin]) mkdirSync(dir);
  const stateRoot = path.join(root, 'state');
  const env = { PATH: bin + path.delimiter + path.dirname(process.execPath), PATHEXT: '.CMD;.EXE' };
  const manifest = path.join(dataRoot, 'manifest.json');
  return { bin, dataRoot, manifest, values: { 'data-root': dataRoot }, m: { home, stateRoot, platform: process.platform, arch: process.arch, env } };
}

const codex = { id: 'codex', version: '0.166.0' };
const cpa = { id: 'cli-proxy-api', version: '8.1.3' };

test('save refuses duplicate manifest pins before preview and with a real approval digest', async (t) => {
  const { dataRoot, manifest, values, m } = saveFixture(t);
  const valid = { files: [{ repo: 'configs/fixture.json', live: '{HOME}/fixture.json' }], tools: [codex, cpa] };
  writeFileSync(path.join(m.home, 'fixture.json'), '{}\n');
  writeFileSync(manifest, JSON.stringify(valid));
  const first = await save(values, m);
  assert.equal(first.status, 'needs-consent');
  assert.deepEqual(first.preview.changes.map((c) => c.path), ['configs/fixture.json']);

  const cases = [
    ['equal tool-owned npm pin', { npmGlobals: ['@openai/codex@0.166.0'] }, /npmGlobals\[0\].*@openai\/codex.*tools\[0\]/],
    ['conflicting tool-owned npm pin', { npmGlobals: ['@openai/codex@0.171.0'] }, /npmGlobals\[0\].*@openai\/codex.*tools\[0\]/],
    ['equal tool entries', { tools: [codex, codex, cpa] }, /tools\[1\].*codex.*tools\[0\]/],
    ['conflicting tool entries', { tools: [codex, { ...codex, version: '0.171.0' }, cpa] }, /tools\[1\].*codex.*tools\[0\]/],
    ['equal npm entries', { npmGlobals: ['@example/tool@1.0.0', '@example/tool@1.0.0'] }, /npmGlobals\[1\].*@example\/tool.*npmGlobals\[0\]/],
    ['conflicting npm entries', { npmGlobals: ['fixture@1.0.0', 'fixture@2.0.0'] }, /npmGlobals\[1\].*fixture.*npmGlobals\[0\]/],
    ['legacy CPA release', { cliProxyApi: { release: cpa.version } }, /cliProxyApi\.release.*tools.*cli-proxy-api/],
  ];
  for (const [label, fields, message] of cases) await t.test(label, async () => {
    const bytes = JSON.stringify({ ...valid, ...fields });
    writeFileSync(manifest, bytes);
    for (const flags of [values, { ...values, approve: first.preview.digest }]) {
      await assert.rejects(save(flags, m), { exitCode: EXIT.invalidInput, message });
      assert.equal(readFileSync(manifest, 'utf8'), bytes);
      assert.deepEqual(readdirSync(dataRoot), ['manifest.json']);
      assert.equal(existsSync(m.stateRoot), false);
    }
  });
});

test('save --select refuses a second pin that selection would introduce', async (t) => {
  const { bin, manifest, values, m } = saveFixture(t);
  fakeCommand(bin, 'codex', 'console.log("codex-cli 0.166.0")');
  const bytes = JSON.stringify({ npmGlobals: ['@openai/codex@0.166.0'] });
  writeFileSync(manifest, bytes);
  await assert.rejects(save({ ...values, select: 'codex' }, m), { exitCode: EXIT.invalidInput, message: /npmGlobals\[0\].*@openai\/codex.*tools\[0\]/ });
  assert.equal(readFileSync(manifest, 'utf8'), bytes);
});

test('a single CPA pin allows a no-write save regardless of local activation state', async (t) => {
  const { dataRoot, manifest, values, m } = saveFixture(t);
  const bytes = JSON.stringify({ tools: [cpa], cliProxyApi: { listenPort: 8317 }, env: { CLI_PROXY_API_HOME: '{HOME}/cpa-8.0.29' } });
  writeFileSync(manifest, bytes);
  const { pointer, shim } = layoutFor(m);
  for (const file of [pointer, shim]) mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(pointer, '8.0.29\n');
  writeFileSync(shim, 'fixture shim\n');

  const first = await save(values, m);
  for (const result of [first, await save({ ...values, approve: first.preview.digest }, m)]) {
    assert.equal(result.status, 'satisfied');
    assert.deepEqual(result.preview.pinChanges, []);
    assert.deepEqual(result.preview.changes, []);
  }
  assert.equal(readFileSync(manifest, 'utf8'), bytes);
  assert.deepEqual(readdirSync(dataRoot), ['manifest.json']);
  assert.equal(readFileSync(pointer, 'utf8'), '8.0.29\n');
  assert.equal(readFileSync(shim, 'utf8'), 'fixture shim\n');
  assert.equal(existsSync(m.stateRoot), false);
});
