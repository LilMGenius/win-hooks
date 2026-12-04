import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { applyLoad, planLoad, LoadError } from '../src/load.mjs';
import { openJournal } from '../src/journal.mjs';
import { rollback } from '../src/rollback.mjs';
import { loadSupport } from '../src/inventory.mjs';
import { readPolicy, writePolicy } from '../src/collect.mjs';

const sha = (s) => createHash('sha256').update(s).digest('hex');
function tmp(t, label) {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'agenv-load-' + label + '-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}
const put = (root, rel, text) => { mkdirSync(path.dirname(path.join(root, rel)), { recursive: true }); writeFileSync(path.join(root, rel), text); };

const profile = {
  files: [
    { repo: 'configs/tool/settings.json', live: '{HOME}/.tool/settings.json', rewritePaths: true },
    { repo: 'configs/tool/same.json', live: '{HOME}/.tool/same.json' },
    { repo: 'secrets/tool/auth.json', live: '{HOME}/.tool/auth.json', optional: true },
  ],
  dirs: [{ repo: 'configs/tool/rules', live: '{HOME}/.tool/rules' }],
  tools: [{ id: 'faketool', version: '1.0.0' }],
};

function world(t) {
  const home = tmp(t, 'home');
  const dataRoot = tmp(t, 'data');
  const stateRoot = path.join(home, 'state');
  put(dataRoot, 'manifest.json', JSON.stringify(profile));
  put(dataRoot, 'configs/tool/settings.json', '{"cache":"{{HOME_FS}}/.tool/cache"}');
  put(dataRoot, 'configs/tool/same.json', 'same');
  put(dataRoot, 'configs/tool/rules/a.rules', 'allow a');
  put(dataRoot, 'secrets/tool/auth.json', '{"saved":"elsewhere"}');
  put(home, '.tool/same.json', 'same');
  put(home, '.tool/settings.json', '{"cache":"old"}');
  put(home, '.tool/auth.json', '{"session":"this machine"}');
  put(home, '.tool/unrelated.json', 'mine');
  put(stateRoot, 'machine-id', 'machine-0001');
  const journal = openJournal({ stateRoot, home });
  return { home, dataRoot, stateRoot, journal };
}

const plan = (w, extra = {}) => planLoad({ dataRoot: w.dataRoot, profile, home: w.home, support: loadSupport(), ...extra });

test('a first load changes only the declared resources that differ', async (t) => {
  const w = world(t);
  const untouched = ['.tool/same.json', '.tool/unrelated.json', '.tool/auth.json', 'state/machine-id'].map((f) => [f, sha(readFileSync(path.join(w.home, f)))]);
  const planned = plan(w);
  assert.deepEqual(planned.plan.actions.map((a) => a.action.inputs.repo).sort(), ['configs/tool/rules/a.rules', 'configs/tool/settings.json']);
  const r = await applyLoad({ planned, approval: planned.digest, stateRoot: w.stateRoot, journal: w.journal });
  assert.deepEqual(r.results.map((x) => x.status), ['changed', 'changed']);
  assert.equal(readFileSync(path.join(w.home, '.tool/settings.json'), 'utf8'), '{"cache":"' + w.home.replaceAll('\\', '/') + '/.tool/cache"}');
  for (const [f, digest] of untouched) assert.equal(sha(readFileSync(path.join(w.home, f))), digest, f + ' changed');
  const second = plan(w);
  assert.equal(second.plan.actions.length, 0);
  const again = await applyLoad({ planned: second, approval: second.digest, stateRoot: w.stateRoot, journal: w.journal });
  assert.deepEqual([again.results.length, again.exitCode], [0, 0]);
});

test('a load writes only the keys a settings file names and keeps the rest of the live file', async (t) => {
  const w = world(t);
  mkdirSync(path.join(w.dataRoot, 'configs/claude'), { recursive: true });
  writeFileSync(path.join(w.dataRoot, 'configs/claude/mcp-servers.json'), JSON.stringify({ mcpServers: { pencil: { command: 'pencil' } } }, null, 2) + '\n');
  writeFileSync(path.join(w.home, '.claude.json'), JSON.stringify({ numStartups: 3, mcpServers: { old: { command: 'old' } } }));
  const p = { ...profile, files: [{ repo: 'configs/claude/mcp-servers.json', live: '{HOME}/.claude.json', only: ['mcpServers'] }], dirs: [] };
  const planned = planLoad({ dataRoot: w.dataRoot, profile: p, home: w.home, support: loadSupport() });
  await applyLoad({ planned, approval: planned.digest, stateRoot: w.stateRoot, journal: w.journal });
  assert.deepEqual(JSON.parse(readFileSync(path.join(w.home, '.claude.json'), 'utf8')), { numStartups: 3, mcpServers: { pencil: { command: 'pencil' } } });
  assert.equal(planLoad({ dataRoot: w.dataRoot, profile: p, home: w.home, support: loadSupport() }).plan.actions.length, 0, 'a second load has nothing to do');
  // Claude Code rewrites ~/.claude.json in its own layout on its next start (measured 2026-11-04 on
  // the clean Windows guest); with the same servers there, a load still has nothing to do.
  writeFileSync(path.join(w.home, '.claude.json'), JSON.stringify({ mcpServers: { pencil: { command: 'pencil' } }, numStartups: 4 }));
  assert.equal(planLoad({ dataRoot: w.dataRoot, profile: p, home: w.home, support: loadSupport() }).plan.actions.length, 0, 'the same values in another layout are not a change');
});

// The fields a profile leaves out (a device id, payment cards) belong to the machine: a load
// writes the profile's values and keeps the machine's own at those paths.
test('a load keeps the machine\'s own values at the fields a settings file omits', async (t) => {
  const w = world(t);
  mkdirSync(path.join(w.dataRoot, 'configs/app'), { recursive: true });
  writeFileSync(path.join(w.dataRoot, 'configs/app/settings.json'), JSON.stringify({ theme: 'dark', paymentUse: { enabled: true } }, null, 2) + '\n');
  mkdirSync(path.join(w.home, '.app'), { recursive: true });
  writeFileSync(path.join(w.home, '.app/settings.json'), JSON.stringify({ theme: 'light', routineDeviceId: 'dev-0002', paymentUse: { cards: [{ last4: '1111' }], enabled: false } }));
  const p = { ...profile, files: [{ repo: 'configs/app/settings.json', live: '{HOME}/.app/settings.json', omit: ['routineDeviceId', 'paymentUse.cards'] }], dirs: [] };
  const planned = planLoad({ dataRoot: w.dataRoot, profile: p, home: w.home, support: loadSupport() });
  await applyLoad({ planned, approval: planned.digest, stateRoot: w.stateRoot, journal: w.journal });
  assert.deepEqual(JSON.parse(readFileSync(path.join(w.home, '.app/settings.json'), 'utf8')), { theme: 'dark', paymentUse: { enabled: true, cards: [{ last4: '1111' }] }, routineDeviceId: 'dev-0002' });
  assert.equal(planLoad({ dataRoot: w.dataRoot, profile: p, home: w.home, support: loadSupport() }).plan.actions.length, 0, 'a second load has nothing to do');
});

// Found by adapter_ecosystem's review: a profile's live path was expanded and written wherever it
// pointed. A profile only ever writes under the home or the CLIProxyAPI home it names.
test('a profile file whose live path leaves the home is refused before anything is planned', (t) => {
  const w = world(t);
  for (const live of ['{HOME}/../outside.json', path.join(os.tmpdir(), 'agenv-escape.json')]) {
    const p = { ...profile, files: [{ repo: 'configs/tool/settings.json', live }], dirs: [] };
    assert.throws(() => planLoad({ dataRoot: w.dataRoot, profile: p, home: w.home, support: loadSupport() }), (e) => e instanceof LoadError && e.code === 'outside-home', live);
  }
});

// Measured 2026-11-04 on the clean Windows guest: opencodex's install rewrote the settings file the
// same load had just written, which then read as a conflict and as work for the next load.
test('settings are written after the software of the same load, and an installer writing them is no conflict', (t) => {
  const w = world(t);
  mkdirSync(path.join(w.dataRoot, 'configs/codex'), { recursive: true });
  writeFileSync(path.join(w.dataRoot, 'configs/codex/config.toml'), 'model = "x"\n');
  const p = { ...profile, files: [{ repo: 'configs/codex/config.toml', live: '{HOME}/.codex/config.toml' }, { repo: 'configs/tool/settings.json', live: '{HOME}/.tool/settings.json' }], dirs: [] };
  const toolPlan = [{ id: 'codex', operation: 'install', version: '0.166.0', after: [], state: 's', preflight: { status: 'planned', permissions: ['network'] } }];
  const planned = planLoad({ dataRoot: w.dataRoot, profile: p, home: w.home, support: loadSupport(), toolPlan });
  const install = planned.plan.actions.find((a) => a.action.adapterId === 'codex');
  const files = planned.plan.actions.filter((a) => a.action.adapterId === 'files');
  assert.ok(files.length >= 1 && files.every((a) => a.runsAfter?.includes(install.action.actionId) && !a.dependsOn.includes(install.action.actionId)), 'every settings write runs after the install without depending on it');
  assert.deepEqual([...planned.unchecked], ['config:configs/codex/config.toml'], 'only the file the installing tool owns skips the drift check');
});

// Measured 2026-11-06 on the clean Windows guest: claude plugin install and marketplace add, list actions
// of the same load, ran after settings.json was written and rewrote it, so a second load planned it again.
test('a settings file is written after the list actions of the tool that owns it', (t) => {
  const w = world(t);
  put(w.dataRoot, 'configs/claude/settings.json', '{"model":"x"}');
  const p = { files: [{ repo: 'configs/claude/settings.json', live: '{HOME}/.claude/settings.json' }], dirs: [] };
  const lists = [{ id: 'list:claudePlugins.enabled:a@m', adapterId: 'lists', operation: 'configure', owner: 'claude-code', inputs: { list: 'claudePlugins.enabled', item: 'a@m' }, writes: ['config:claude-plugin/a@m'], after: [], permissions: ['network', 'write-home'] }];
  const actions = planLoad({ dataRoot: w.dataRoot, profile: p, home: w.home, support: loadSupport(), lists }).plan.actions;
  const plugin = actions.find((a) => a.action.adapterId === 'lists');
  const settings = actions.find((a) => a.action.adapterId === 'files');
  assert.ok(settings.runsAfter?.includes(plugin.action.actionId), 'settings.json waits for the plugin install');
});

// The plugin and marketplace records Claude Code's installer writes name the source machine's versions,
// commits and update times; the claudePlugins lists reproduce them, so a load never copies them.
// Measured 2026-11-06 on the clean Windows guest: Miniconda3's installer, a winget entry of the same load, wrote
// its Anaconda Prompt profiles into the Windows Terminal settings the load had just restored.
test('settings files are written after the vendor installers of the same load', (t) => {
  const w = world(t);
  const p = { files: [{ repo: 'configs/tool/same.json', live: '{HOME}/.tool/other.json' }], dirs: [] };
  const lists = ['Anaconda.Miniconda3', 'git'].map((item, i) => ({ id: 'list:' + (i ? 'packageLists.chocoPackages' : 'packageLists.wingetPackages') + ':' + item, adapterId: 'lists', operation: 'configure', inputs: { list: i ? 'packageLists.chocoPackages' : 'packageLists.wingetPackages', item }, writes: ['package:x/' + item], after: [], permissions: ['network', 'write-home'] }));
  lists.push({ id: 'list:npmGlobals:a@1', adapterId: 'lists', operation: 'install', inputs: { list: 'npmGlobals', item: 'a@1', version: '1' }, writes: ['package:npm/a'], after: [], permissions: ['network', 'write-home'] });
  const actions = planLoad({ dataRoot: w.dataRoot, profile: p, home: w.home, support: loadSupport(), lists }).plan.actions;
  const id = (item) => actions.find((a) => a.action.inputs.item === item).action.actionId;
  const file = actions.find((a) => a.action.adapterId === 'files');
  assert.deepEqual([id('Anaconda.Miniconda3'), id('git')].every((x) => file.runsAfter?.includes(x)), true, 'after winget and Chocolatey installers');
  assert.equal(file.runsAfter?.includes(id('a@1')) ?? false, false, 'a file a manager reads (an .npmrc) may still go first');
});

test('a file the owning adapter declares derived is never copied, even when an older manifest lists it', (t) => {
  const w = world(t);
  put(w.dataRoot, 'configs/claude/plugins/installed_plugins.json', '{"version":2,"plugins":{}}');
  const p = { files: [{ repo: 'configs/claude/plugins/installed_plugins.json', live: '{HOME}/.claude/plugins/installed_plugins.json', rewritePaths: true }], dirs: [] };
  const planned = planLoad({ dataRoot: w.dataRoot, profile: p, home: w.home, support: loadSupport() });
  assert.deepEqual(planned.plan.actions, []);
  assert.deepEqual(planned.derived.map((d) => d.repo), ['configs/claude/plugins/installed_plugins.json']);
});

// Measured 2026-11-06 on the clean Windows guest: once Visual Studio was installed, launching Windows Terminal
// rewrote the restored settings.json, adding the Developer shells it generates for this machine's Visual Studio
// instance and writing keybindings in its own order, so every second load planned the file again.
test('Windows Terminal adding its generated profiles and reordering keybindings is not drift, a person edit is', (t) => {
  const w = world(t);
  const saved = { keybindings: [{ id: 'a', keys: 'ctrl+c' }, { id: 'b', keys: 'ctrl+v' }], profiles: { list: [{ guid: '{1}', name: 'PowerShell', source: 'Windows.Terminal.PowershellCore' }, { guid: '{2}', name: 'cmd' }] } };
  put(w.dataRoot, 'configs/terminal/windows-terminal.json', JSON.stringify(saved, null, 2));
  const live = '{HOME}/AppData/Local/Packages/Microsoft.WindowsTerminal_8wekyb3d8bbwe/LocalState/settings.json';
  // Planned as this platform: the comparison follows the repo path, whatever the OS.
  const p = { files: [{ repo: 'configs/terminal/windows-terminal.json', live }], dirs: [] };
  const target = path.join(w.home, 'AppData/Local/Packages/Microsoft.WindowsTerminal_8wekyb3d8bbwe/LocalState/settings.json');
  const rewritten = { profiles: { list: [...saved.profiles.list, { guid: '{9}', name: 'Developer PowerShell for VS 18', source: 'Windows.Terminal.VisualStudio' }] }, keybindings: [saved.keybindings[1], saved.keybindings[0]] };
  put(w.home, path.relative(w.home, target), JSON.stringify(rewritten, null, 4));
  const plan = () => planLoad({ dataRoot: w.dataRoot, profile: p, home: w.home, support: loadSupport() }).plan.actions.map((a) => a.action.inputs.repo);
  assert.deepEqual(plan(), [], 'what Windows Terminal writes on its own is not planned');
  put(w.home, path.relative(w.home, target), JSON.stringify({ ...rewritten, profiles: { list: [{ guid: '{2}', name: 'cmd renamed' }, ...rewritten.profiles.list.slice(0, 1)] } }));
  assert.deepEqual(plan(), ['configs/terminal/windows-terminal.json'], 'a profile the person changed is drift');
});

test('a load logs each action start and end with its duration under the state root', async (t) => {
  const w = world(t);
  const planned = plan(w);
  const r = await applyLoad({ planned, approval: planned.digest, stateRoot: w.stateRoot, journal: w.journal });
  const dir = path.join(w.stateRoot, 'logs');
  const [file] = readdirSync(dir);
  assert.match(file, /^load-\d{4}-\d{2}-\d{2}\.jsonl$/);
  const lines = readFileSync(path.join(dir, file), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  assert.deepEqual(lines.filter((l) => l.type === 'end').map((l) => [l.runId, l.adapterId, l.status, typeof l.durationMs]), r.results.map(() => [r.runId, 'files', 'changed', 'number']));
  assert.equal(lines.filter((l) => l.type === 'start').length, r.results.length);
});

test('drift after the plan is a conflict and the drifted file is kept', async (t) => {
  const w = world(t);
  const planned = plan(w);
  writeFileSync(path.join(w.home, '.tool/settings.json'), 'edited after planning');
  const r = await applyLoad({ planned, approval: planned.digest, stateRoot: w.stateRoot, journal: w.journal });
  const settings = r.results[planned.plan.actions.findIndex((a) => a.action.inputs.repo === 'configs/tool/settings.json')];
  assert.equal(settings.status, 'conflict');
  assert.equal(readFileSync(path.join(w.home, '.tool/settings.json'), 'utf8'), 'edited after planning');
  assert.equal(r.exitCode, 4);
});

// Measured 2026-11-06 on the clean Windows guest: the load log named a hundred failed list actions
// with no cause, so the step that went wrong could only be read once the whole load had ended.
test('the load log carries the cause of every action that did not complete', async (t) => {
  const w = world(t);
  const planned = plan(w);
  writeFileSync(path.join(w.home, '.tool/settings.json'), 'edited after planning');
  const r = await applyLoad({ planned, approval: planned.digest, stateRoot: w.stateRoot, journal: w.journal });
  const dir = path.join(w.stateRoot, 'logs');
  const ends = readFileSync(path.join(dir, readdirSync(dir)[0]), 'utf8').trim().split('\n').map((l) => JSON.parse(l)).filter((l) => l.type === 'end');
  const conflict = ends.find((l) => l.status === 'conflict');
  assert.match(conflict?.reason ?? '', /changed after the plan was made/);
  assert.equal(conflict.reason, r.results.find((x) => x.status === 'conflict').evidence[0].summary);
  assert.ok(ends.filter((l) => l.status === 'changed').every((l) => !('reason' in l)), 'a completed action carries no reason');
});

test('approval must name the plan, and a missing tool needs its adapter', async (t) => {
  const w = world(t);
  const planned = plan(w, { inventory: { tools: [{ id: 'faketool', installed: false }] } });
  await assert.rejects(applyLoad({ planned, approval: 'f'.repeat(64), stateRoot: w.stateRoot, journal: w.journal }), (e) => e instanceof LoadError && e.code === 'approval-mismatch');
  const r = await applyLoad({ planned, approval: planned.digest, stateRoot: w.stateRoot, journal: w.journal });
  const install = r.results.find((x) => x.operation === 'install');
  assert.equal(install.status, 'unsupported');
  assert.equal(r.exitCode, 5);
});

test('an interrupted load keeps the owned rollback evidence of what it wrote', async (t) => {
  const w = world(t);
  const planned = plan(w);
  const controller = new AbortController();
  let writes = 0;
  const watching = openJournal({ stateRoot: w.stateRoot, home: w.home });
  const journal = { ...watching, operation(e) { watching.operation(e); if (e.type === 'receipt' && ++writes === 1) controller.abort(); } };
  const r = await applyLoad({ planned, approval: planned.digest, stateRoot: w.stateRoot, journal, signal: controller.signal, runId: 'load-test' });
  assert.deepEqual(r.results.map((x) => x.status).sort(), ['cancelled', 'changed']);
  const back = rollback({ journal: watching, runId: 'load-test' });
  assert.deepEqual(back.map((x) => x.status), ['changed']);
  assert.equal(readFileSync(path.join(w.home, '.tool/settings.json'), 'utf8'), '{"cache":"old"}');
  assert.equal(existsSync(path.join(w.home, '.tool/rules/a.rules')), false);
});

test('loading an older profile keeps a disabled privacy setting and still loads its data', async (t) => {
  const w = world(t);
  await writePolicy(w.stateRoot, { collection: 'disabled' });
  const old = { files: [{ repo: 'configs/tool/settings.json', live: '{HOME}/.tool/settings.json', rewritePaths: true }], dirs: [], npmGlobals: [], name: 'legacy-profile' };
  const planned = planLoad({ dataRoot: w.dataRoot, profile: old, home: w.home, support: loadSupport() });
  const r = await applyLoad({ planned, approval: planned.digest, stateRoot: w.stateRoot, journal: w.journal });
  assert.deepEqual(r.results.map((x) => x.status), ['changed']);
  assert.deepEqual(await readPolicy(w.stateRoot), { collection: 'disabled' });
});

test('two profile files naming one live file never write at once, so --jobs 4 ends as --jobs 1 does', async (t) => {
  // scripts/benchmark.mjs plants this overlap: the first write in plan order lands, and the second
  // finds the file changed since the plan and stops as a conflict, whatever --jobs is.
  const outcomes = [];
  for (const jobs of [1, 4, 4, 4, 4]) {
    const w = world(t);
    put(w.dataRoot, 'configs/shared/a.json', '{"from":"a"}');
    put(w.dataRoot, 'configs/shared/b.json', '{"from":"b"}');
    const shared = { ...profile, files: ['a', 'b'].map((n) => ({ repo: 'configs/shared/' + n + '.json', live: '{HOME}/.shared/settings.json' })), dirs: [] };
    const planned = planLoad({ dataRoot: w.dataRoot, profile: shared, home: w.home, support: loadSupport() });
    const [first, second] = planned.plan.actions.map((a) => a.action);
    assert.ok(first.resourceKeys.some((k) => second.resourceKeys.includes(k)), 'the two writes of one live file share no resource key');
    const r = await applyLoad({ planned, approval: planned.digest, stateRoot: w.stateRoot, journal: w.journal, jobs });
    outcomes.push(JSON.stringify({ statuses: r.results.map((x) => x.status), live: readFileSync(path.join(w.home, '.shared/settings.json'), 'utf8'), first: first.inputs.repo }));
  }
  assert.equal(new Set(outcomes).size, 1, outcomes.join('\n'));
  assert.deepEqual(JSON.parse(outcomes[0]).statuses, ['changed', 'conflict']);
});
