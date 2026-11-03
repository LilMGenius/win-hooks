import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { builtinRegistry, loadSupport, supportCell } from '../src/inventory.mjs';
import { declarationFor, planTools, preflight } from '../src/lifecycle.mjs';
import { planLoad } from '../src/load.mjs';
import { execute } from '../src/executor.mjs';
import { explainChoices, recommend } from '../src/recommend.mjs';
import { NO_LINUX, NO_WINDOWS } from '../adapters/ghostty/adapter.mjs';
import { NO_WINDOWS as TMUX_NO_WINDOWS, parseVersion as tmuxVersion } from '../adapters/tmux/adapter.mjs';

function tmp(t, label) {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'agenv-term-' + label + '-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}
const ctxFor = (t, platform, extra = {}) => { const home = tmp(t, 'h'); return { env: { PATH: home }, platform, arch: 'x64', home, ghosttyApps: [], ...extra }; };

test('a Windows or Linux choice of Ghostty is explained before anything runs and nothing replaces it', async (t) => {
  const registry = await builtinRegistry();
  for (const [platform, reason] of [['win32', NO_WINDOWS], ['linux', NO_LINUX]]) {
    const ctx = ctxFor(t, platform);
    const pf = await preflight(registry.get('ghostty'), 'install', ctx, { version: '1.2.3' }, { installed: false });
    assert.deepEqual([pf.blocked?.status, pf.blocked?.reason], ['unsupported', reason]);
    const profile = { files: [], dirs: [], tools: [{ id: 'ghostty', version: '1.2.3' }] };
    const entries = await planTools({ registry, profile, inventory: null, ctx });
    const planned = planLoad({ dataRoot: ctx.home, profile, home: ctx.home, platform, toolPlan: entries, support: loadSupport() });
    assert.deepEqual(planned.plan.actions.map((a) => [a.action.adapterId, a.requires, a.blocked?.reason]), [['ghostty', 'blocked', reason]], 'only the chosen tool, blocked with its reason');
    let applied = 0;
    const out = await execute({ plan: planned.plan, adapters: { ghostty: { observe: async (k) => Object.fromEntries(k.map((x) => [x, null])), apply: async () => { applied++; return { status: 'changed' }; } } }, lockRoot: path.join(ctx.home, 'locks'), consented: true });
    assert.deepEqual([out.results[0].status, applied], ['unsupported', 0]);
    assert.deepEqual(explainChoices({ ids: ['ghostty'], registry, platform }).map((e) => e.reason), [reason]);
  }
});

test('Ghostty on macOS goes through the Homebrew cask and its app bundle is read without starting it', async (t) => {
  const registry = await builtinRegistry();
  const g = registry.get('ghostty');
  assert.deepEqual(declarationFor(g, 'install', 'darwin').plan({}, {}), [{ run: ['brew', 'install', '--cask', 'ghostty'] }]);
  const app = path.join(tmp(t, 'apps'), 'Ghostty.app');
  mkdirSync(path.join(app, 'Contents'), { recursive: true });
  writeFileSync(path.join(app, 'Contents', 'Info.plist'), '<plist><dict><key>CFBundleShortVersionString</key>\n<string>1.2.3</string></dict></plist>');
  const seen = await g.detect(ctxFor(t, 'darwin', { ghosttyApps: [app] }));
  assert.deepEqual([seen.installed, seen.route.version, seen.executable], [true, '1.2.3', null]);
  const none = await g.detect(ctxFor(t, 'darwin'));
  assert.equal(none.installed, false);
});

test('tmux installs from the platform packages, and on Windows names WSL instead of another tool', async (t) => {
  const registry = await builtinRegistry();
  const tmux = registry.get('tmux');
  const env = { DEBIAN_FRONTEND: 'noninteractive' };
  assert.deepEqual(declarationFor(tmux, 'install', 'linux').plan({ uid: 1000 }, {}), [{ run: ['sudo', '-n', 'apt-get', 'update'], env }, { run: ['sudo', '-n', 'apt-get', 'install', '-y', '--no-install-recommends', 'tmux'], env }], 'the index is refreshed before installing');
  assert.deepEqual(declarationFor(tmux, 'install', 'linux').plan({ uid: 0 }, {})[1].run.slice(0, 2), ['apt-get', 'install']);
  assert.deepEqual(declarationFor(tmux, 'install', 'darwin').plan({}, {}), [{ run: ['brew', 'install', 'tmux'] }]);
  const win = await preflight(tmux, 'install', ctxFor(t, 'win32'), { version: '3.4' }, { installed: false });
  assert.deepEqual([win.blocked?.status, win.blocked?.reason], ['unsupported', TMUX_NO_WINDOWS]);
  assert.equal(tmuxVersion('tmux 3.4\n'), '3.4');
  assert.equal(tmuxVersion('tmux next-3.5'), '3.5');
});

test('the session role on Windows points at WSL and says when turning it on is the person\'s step', async (t) => {
  const registry = await builtinRegistry();
  const missing = await recommend({ roles: ['session', 'terminal'], registry, ctx: ctxFor(t, 'win32', { wsl: { present: false, distributions: [] } }) });
  assert.equal(missing[0].recommend, null);
  assert.equal(missing[0].via, 'wsl');
  assert.match(missing[0].next, /WSL is not installed.*wsl --install/);
  assert.equal(missing[1].recommend, null, 'no terminal is installed on Windows in place of the choice');
  const empty = await recommend({ roles: ['session'], registry, ctx: ctxFor(t, 'win32', { wsl: { present: true, distributions: [] } }) });
  assert.match(empty[0].next, /has no distribution/);
  const ready = await recommend({ roles: ['session'], registry, ctx: ctxFor(t, 'win32', { wsl: { present: true, distributions: ['Ubuntu'] } }) });
  assert.equal(ready[0].next, undefined);
  const mac = await recommend({ roles: ['terminal', 'session'], registry, ctx: ctxFor(t, 'darwin') });
  assert.deepEqual(mac.map((r) => [r.recommend, r.installed]), [['ghostty', false], ['tmux', false]]);
});

test('every ghostty and tmux cell is explicit and agrees with what each adapter declares', async () => {
  const support = loadSupport();
  const registry = await builtinRegistry();
  for (const id of ['ghostty', 'tmux']) for (const os of support.os) for (const arch of support.arch) for (const operation of support.operations) {
    assert.ok(support.cells.some((c) => c.adapter === id && [os, '*'].includes(c.os) && [arch, '*'].includes(c.arch) && c.operation === operation), [id, os, arch, operation].join(' '));
    if (operation === 'detect') continue;
    const cell = supportCell(support, { adapter: id, os, arch, operation });
    const decl = declarationFor(registry.get(id), operation, { windows: 'win32', macos: 'darwin', linux: 'linux' }[os]);
    assert.equal(['unsupported', 'not-applicable'].includes(cell.status), !decl.supported, [id, os, operation, cell.status].join(' '));
    if (!decl.supported) assert.equal(cell.reason, decl.reason, 'the cell gives the reason the adapter declares');
  }
});

