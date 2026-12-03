import { test } from 'node:test';
import assert from 'node:assert/strict';
import { copyFileSync, linkSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRegistry } from '../src/adapters.mjs';
import { builtinRegistry, loadSupport, supportCell } from '../src/inventory.mjs';
import { applyOperation, declarationFor, planTools, preflight } from '../src/lifecycle.mjs';
import { binDir, codeLauncher, parseCodeVersion } from '../adapters/vscode/adapter.mjs';

const win = process.platform === 'win32';

function tmp(t, label) {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'agenv-vsc-' + label + '-'));
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }));
  return dir;
}

// An installed editor: the application folder with its package.json and nothing on PATH.
function appOnly(t, version = '1.144.1') {
  const root = path.join(tmp(t, 'app'), 'Microsoft VS Code');
  mkdirSync(path.join(root, 'resources', 'app'), { recursive: true });
  writeFileSync(path.join(root, 'resources', 'app', 'package.json'), JSON.stringify({ name: 'code-oss-dev', version }));
  const empty = tmp(t, 'path');
  return { root, ctx: { env: { PATH: empty, PATHEXT: '.COM;.EXE;.BAT;.CMD' }, platform: process.platform, arch: process.arch, home: empty, vscodeRoots: [root] } };
}

test('seeing the application never makes the code command count as present', async (t) => {
  const { ctx } = appOnly(t);
  const registry = await builtinRegistry();
  const appSeen = await registry.get('vscode').detect(ctx);
  const cliSeen = await registry.get('vscode-cli').detect(ctx);
  assert.deepEqual([appSeen.installed, appSeen.route.version, appSeen.executable], [true, '1.144.1', null]);
  assert.equal(cliSeen.installed, false);
  const profile = { tools: [{ id: 'vscode', version: '1.144.1' }, { id: 'vscode-cli', version: '1.144.1' }] };
  const entries = await planTools({ registry: createRegistry([registry.get('vscode'), registry.get('vscode-cli')]), profile, inventory: null, ctx });
  assert.deepEqual(entries.map((e) => [e.id, e.operation, e.after]), [['vscode-cli', 'install', []]], 'the present editor adds nothing; the missing command is planned');
  const pf = await preflight(registry.get('vscode-cli'), 'install', ctx, { version: '1.144.1' }, cliSeen);
  assert.equal(pf.status, 'planned');
  assert.deepEqual(pf.steps, [{ pathAdd: binDir(ctx) }]);
  assert.deepEqual(pf.requires, ['vscode']);
});

test('the command counts as installed only when a fresh launch starts it at the editor version', async (t) => {
  const { ctx } = appOnly(t);
  const cli = (await builtinRegistry()).get('vscode-cli');
  const added = [];
  const found = { ...ctx, addToPath: async (dir) => { added.push(dir); return { changed: true }; }, freshLaunch: async () => ({ status: 'satisfied', selected: path.join(binDir(ctx), 'code'), versionText: '1.144.1\n0123abcd\nx64\n' }) };
  const ok = await applyOperation(cli, 'install', found, { version: '1.144.1' });
  assert.equal(ok.status, 'changed', ok.summary);
  assert.deepEqual(added, [binDir(ctx)]);
  const lost = { ...found, freshLaunch: async () => ({ status: 'failed', reason: 'a fresh launch does not find code' }) };
  const no = await applyOperation(cli, 'install', lost, { version: '1.144.1' });
  assert.deepEqual([no.status, no.code], ['failed', 'launch-failed']);
  const stale = { ...found, freshLaunch: async () => ({ status: 'satisfied', selected: 'elsewhere', versionText: '1.90.0\nffff\nx64' }) };
  assert.equal((await applyOperation(cli, 'install', stale, { version: '1.144.1' })).code, 'version-mismatch');
});

test('code.cmd is started as the editor binary on its CLI script, never through cmd.exe', async (t) => {
  const dir = path.join(tmp(t, 'shim'), 'Microsoft VS Code');
  mkdirSync(path.join(dir, 'bin'), { recursive: true });
  mkdirSync(path.join(dir, 'abc123', 'resources', 'app', 'out'), { recursive: true });
  writeFileSync(path.join(dir, 'bin', 'code.cmd'), '@echo off\r\nsetlocal\r\nset VSCODE_DEV=\r\nset ELECTRON_RUN_AS_NODE=1\r\n"%~dp0..\\Code.exe" "%~dp0..\\abc123\\resources\\app\\out\\cli.js" %*\r\nIF %ERRORLEVEL% NEQ 0 EXIT /b %ERRORLEVEL%\r\nendlocal\r\n');
  const l = await codeLauncher(path.join(dir, 'bin', 'code.cmd'), ['--version']);
  assert.equal(l.executable, path.join(dir, 'Code.exe'));
  assert.deepEqual(l.args, [path.join(dir, 'abc123', 'resources', 'app', 'out', 'cli.js'), '--version']);
  assert.equal(l.env.ELECTRON_RUN_AS_NODE, '1');
  assert.equal(await codeLauncher(path.join(dir, 'bin', 'other.sh'), []), null);
  assert.equal(parseCodeVersion('1.144.1\n0123abcd\nx64'), '1.144.1');
  if (!win) return;
  // On Windows, detection runs that launcher end to end: Node stands in for Code.exe, which runs
  // the same way under ELECTRON_RUN_AS_NODE.
  try { linkSync(process.execPath, path.join(dir, 'Code.exe')); } catch { copyFileSync(process.execPath, path.join(dir, 'Code.exe')); }
  writeFileSync(path.join(dir, 'abc123', 'resources', 'app', 'out', 'cli.js'), 'console.log("1.144.1\\nabc123\\nx64")');
  const seen = await (await builtinRegistry()).get('vscode-cli').detect({ env: { PATH: path.join(dir, 'bin'), PATHEXT: '.CMD' }, platform: 'win32', home: dir });
  assert.deepEqual([seen.installed, seen.executable, seen.route.version], [true, true, '1.144.1']);
  assert.ok(!seen.ambiguities.some((a) => a.kind === 'batch-shim'), JSON.stringify(seen.ambiguities));
});

test('every vscode and vscode-cli cell is explicit and agrees with what each adapter declares', async () => {
  const support = loadSupport();
  const registry = await builtinRegistry();
  for (const id of ['vscode', 'vscode-cli']) for (const os of support.os) for (const arch of support.arch) for (const operation of support.operations) {
    assert.ok(support.cells.some((c) => c.adapter === id && [os, '*'].includes(c.os) && [arch, '*'].includes(c.arch) && c.operation === operation), [id, os, arch, operation].join(' '));
    const cell = supportCell(support, { adapter: id, os, arch, operation });
    if (operation === 'detect') continue;
    const decl = declarationFor(registry.get(id), operation, { windows: 'win32', macos: 'darwin', linux: 'linux' }[os]);
    assert.equal(['unsupported', 'not-applicable'].includes(cell.status), !decl.supported, [id, os, operation].join(' '));
    if (id === 'vscode-cli') assert.notEqual(cell.evidence, supportCell(support, { adapter: 'vscode', os, arch, operation: 'detect' }).evidence ?? 'none', 'application evidence never stands for the command');
  }
});

