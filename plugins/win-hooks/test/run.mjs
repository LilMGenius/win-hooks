// One test per documented CASE, each driving the real CLI against a fixture
// plugin in an isolated sandbox. Zero dependencies beyond node.
//
//   node test/run.mjs
//
// Coverage is derived by the harness from these test names, so a test that
// proves a CASE must name it.

import { spawnSync } from 'node:child_process';
import { copyFileSync, cpSync, existsSync, lstatSync, mkdirSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import {
  addBom, assert, assertContains, assertLacks, dispatchThrough, hookMap, read, REPO, summarize, test,
  toCrlf,
} from './harness.mjs';
import { DISPATCHER_FILES, isDispatchable, isIncompatible, MAP_FILE, orphanHookFiles, trailingArgs, hookName } from '../src/rules.mjs';
import { eachHook, HOSTS } from '../src/hosts.mjs';
import { compareVersions, restoreStaleRoots } from '../src/stale.mjs';

const healthy = (sb, host) => {
  const { out } = sb.run('status', host);
  assert(out.includes('healthy'), 'expected a clean bill of health, got:\n' + out);
};

const statusOf = (sb, host = 'claude') => sb.run('status', host).out;

const writeSettings = (sb, command) => {
  writeFileSync(sb.settingsFile, JSON.stringify({
    hooks: { SessionStart: [{ hooks: [{ type: 'command', command }] }] },
  }, null, 2));
};

// -- Rules: pure decisions, no sandbox ---------------------------------

const claude = { rootVar: 'CLAUDE_PLUGIN_ROOT', isInstalled: () => false };
const R = '${CLAUDE_PLUGIN_ROOT}';

test('CASE-07: a .sh target is incompatible, a .cmd command is not', () => {
  assert(isIncompatible('bash ' + R + '/hooks/check.sh', claude), '.sh should be flagged');
  assert(!isIncompatible('"' + R + '/_hooks/run-hook.cmd" check', claude), 'already-patched should be skipped');
  assert(!isIncompatible('node ' + R + '/hooks/check.js', claude), 'node resolves under both dispatchers');
});

test('CASE-08: a bare command is flagged only when it is not installed', () => {
  assert(isIncompatible('wh-nonexistent --check', claude), 'missing binary should be flagged');
  assert(!isIncompatible('wh-nonexistent --check', { ...claude, isInstalled: () => true }), 'installed binary is fine');
});

test('CASE-09: bare python3 is always wrapped, even with a path argument', () => {
  assert(isIncompatible('python3 ' + R + '/hooks/x.py', claude), 'bare python3 should be flagged');
});

test('CASE-10: only the arguments after the script path are preserved', () => {
  assert(trailingArgs('bash ' + R + '/hooks/check.sh --strict -v', 'CLAUDE_PLUGIN_ROOT') === '--strict -v',
    'the script path itself must not come back as an argument');
  assert(trailingArgs('bash ' + R + '/hooks/check.sh', 'CLAUDE_PLUGIN_ROOT') === '', 'no arguments means none');
});

test('hook names are extensionless and derived from the target', () => {
  assert(hookName('bash ' + R + '/hooks/my_hook.sh', 'CLAUDE_PLUGIN_ROOT') === 'my-hook', 'underscore -> dash, no extension');
  assert(hookName('tool mcp -k inject-defaults', 'CLAUDE_PLUGIN_ROOT') === 'inject-defaults', 'keyed invocation names itself');
});

test('CASE-34: a wrapper the map shadows is a leftover, one it does not is a bridge', () => {
  const files = ['run-hook.cmd', 'run.mjs', MAP_FILE, 'session-start', 'not-yet-an-entry', 'bash-CLAUDEPLUGINROOThooksxsh'];
  const orphans = orphanHookFiles(files, { 'session-start': { target: 'hooks/session-start.sh' } },
    ['session-start', 'not-yet-an-entry']);
  assert(!orphans.includes('not-yet-an-entry'),
    'a dispatched name the map does not define is the only way that hook runs: ' + orphans.join(', '));
  assert(orphans.join(',') === 'session-start,bash-CLAUDEPLUGINROOThooksxsh',
    'the shadowed wrapper and the undispatched name are what nothing can reach: ' + orphans.join(', '));
});

// win-hooks ships inside agenv@show-me-the-env, and shipped as show-me-the-env@show-me-the-env
// before that. Under either name, as under win-hooks, it never patches itself: its own hooks already
// dispatch through run-hook.cmd, and a rewrite would replace the dispatcher it runs from. Another
// plugin beside it is still repaired, so the name does not switch the repair off.
for (const [host, name] of [['claude', 'agenv'], ['codex', 'agenv'], ['claude', 'show-me-the-env'], ['codex', 'show-me-the-env']]) {
  test('the plugin never patches itself under its ' + name + ' name on ' + host, (sb) => {
    const own = sb.install('shScript', name, host);
    const other = sb.install('shScript', 'beside-' + name, host);
    const before = read(join(own, 'hooks/hooks.json'));
    sb.run('heal', host);
    assert(read(join(own, 'hooks/hooks.json')) === before, 'its own hooks.json must be left as shipped');
    assert(!existsSync(join(own, host === 'codex' ? '_codex_hooks' : '_hooks')), 'no dispatcher copy may be written into itself');
    assertContains(join(other, 'hooks/hooks.json'), host === 'codex' ? '_codex_hooks' : '_hooks/run-hook.cmd');
  });
}

// -- Shipped files: what win-hooks cannot repair for itself ------------

// A broken manifest means the engine never dispatches. `timeout` is in SECONDS
// for both hosts, and shipped once as 60000 - not a wider safety margin but the
// absence of one, since a hung run would have hung the session for 16 hours.
test('the shipped hook manifests declare timeouts in seconds', () => {
  for (const name of ['hooks/hooks.json', 'hooks/codex-hooks.json']) {
    const raw = read(join(REPO, name));
    assert(!raw.startsWith('\uFEFF'), name + ' must not carry a BOM');
    for (const [, value] of raw.matchAll(/"timeout":\s*(\d+)/g)) {
      assert(Number(value) <= 600, name + ' timeout ' + value + ' is not seconds');
    }
  }
});

// win-hooks' hooks ship from the agenv plugin at the repository root, so each
// hook command names its dispatcher under plugins/win-hooks of that root, and
// the root's manifests name these hook files.
test('the agenv plugin at the repository root ships the hooks, and every hook command names a file it carries', () => {
  const pluginRoot = join(REPO, '../..');
  const manifests = { 'hooks/hooks.json': '.claude-plugin/plugin.json', 'hooks/codex-hooks.json': '.codex-plugin/plugin.json' };
  for (const [name, manifest] of Object.entries(manifests)) {
    const declared = JSON.parse(read(join(pluginRoot, manifest))).hooks;
    assert(declared === './plugins/win-hooks/' + name, manifest + ' must declare ' + name + ', got ' + declared);
    for (const { hook } of eachHook(JSON.parse(read(join(REPO, name))))) {
      for (const command of [hook.command, hook.commandWindows].filter(Boolean)) {
        const file = command.match(/\$\{(?:CLAUDE_)?PLUGIN_ROOT\}([^"]+)"/)?.[1];
        assert(file && existsSync(join(pluginRoot, file)), name + ': ' + command + ' names no file the plugin carries');
      }
    }
  }
});

// hooks/run.mjs ships alone into foreign plugins, so it cannot import the
// name of the descriptor file it reads. That copy is deliberate; this is what
// stops it drifting from the module that owns the name.
test('the shipped dispatcher reads the descriptor file src/rules.mjs names', () => {
  assertContains(join(REPO, 'hooks/run.mjs'), "join(HOOK_DIR, '" + MAP_FILE + "'");
});

test('CASE-03: the repo pins LF, and the files bash executes carry no CRLF', () => {
  assertContains(join(REPO, '.gitattributes'), '* text=auto eol=lf');
  for (const name of ['hooks/run-hook.cmd']) {
    assertContains(join(REPO, '.gitattributes'), name + ' text eol=lf');
    assertLacks(join(REPO, name), '\r\n');
  }
});

test('CASE-17: no blanket error suppression in the engine', () => {
  for (const file of readdirSync(join(REPO, 'src'))) {
    assertLacks(join(REPO, 'src', file), '|| true');
  }
});

// -- Claude Code pipeline ----------------------------------------------

test('CASE-07: a bash-prefixed .sh hook gets a descriptor', (sb) => {
  const plugin = sb.install('shScript', 'case07');
  sb.run('heal', 'claude');
  assertContains(join(plugin, 'hooks/hooks.json'), '_hooks/run-hook.cmd');
  const entry = hookMap(plugin).check;
  assert(entry.exec === 'bash' && entry.target === 'hooks/check.sh',
    'expected a bash descriptor for the script, got: ' + JSON.stringify(entry));
  healthy(sb, 'claude');
});

// The one fixture that is ever executed. Every other test proves the engine
// decided correctly; this proves the decision runs, through the whole real
// chain - cmd.exe, run-hook.cmd, run.mjs, bash, the plugin's own script - on
// this machine's PATH. A descriptor no dispatcher can execute would pass
// every assertion above it.
test('CASE-07: a patched .sh hook runs end to end', (sb) => {
  const plugin = sb.install('shScript', 'case07run');
  sb.run('heal', 'claude');
  const r = sb.exec(plugin, 'check');
  assert(r.status === 0, 'the dispatched hook should succeed: ' + JSON.stringify(r));
  assert(r.out === 'checked', 'and run the plugin\'s own script: ' + JSON.stringify(r));
});

test('CASE-09: a bare python3 hook is wrapped with a resolved interpreter', (sb) => {
  const plugin = sb.install('barePython', 'case09');
  sb.run('heal', 'claude');
  const entry = hookMap(plugin).x;
  assert(entry.target === 'hooks/x.py', 'the descriptor should still target the script: ' + JSON.stringify(entry));
  assert(/[\\/]/.test(entry.exec || ''), 'and name a probed absolute interpreter, not a bare one: ' + entry.exec);
  healthy(sb, 'claude');
});

test('CASE-21: with no working Python the hook degrades to a no-op', (sb) => {
  const plugin = sb.install('barePython', 'case21');
  sb.runWithoutPython('heal', 'claude');
  const entry = hookMap(plugin).x;
  assert(entry.disabled, 'expected a disabled descriptor, got: ' + JSON.stringify(entry));
  assert(!entry.target, 'and nothing left for run.mjs to start: ' + JSON.stringify(entry));
});

test('CASE-01: a BOM-corrupted hooks.json is sanitized before patching', (sb) => {
  const plugin = sb.install('shScript', 'case01');
  addBom(join(plugin, 'hooks/hooks.json'));
  sb.run('heal', 'claude');
  assertLacks(join(plugin, 'hooks/hooks.json'), '\uFEFF');
  assert(hookMap(plugin).check, 'the hook should still have been patched');
  healthy(sb, 'claude');
});

test('CASE-02: a CRLF hooks.json is normalized before patching', (sb) => {
  const plugin = sb.install('shScript', 'case02');
  toCrlf(join(plugin, 'hooks/hooks.json'));
  sb.run('heal', 'claude');
  assertLacks(join(plugin, 'hooks/hooks.json'), '\r\n');
  assert(hookMap(plugin).check, 'the hook should still have been patched');
  healthy(sb, 'claude');
});

test('CASE-05: the patched hooks.json is still valid JSON', (sb) => {
  const plugin = sb.install('shScript', 'case05');
  addBom(join(plugin, 'hooks/hooks.json'));
  toCrlf(join(plugin, 'hooks/hooks.json'));
  sb.run('heal', 'claude');
  const parsed = JSON.parse(read(join(plugin, 'hooks/hooks.json')));
  assert(parsed.hooks.PreToolUse[0].hooks[0].command.includes('run-hook.cmd'), 'the parsed command should be the patched one');
});

test('CASE-19: generated paths never contain a doubled slash', (sb) => {
  const plugin = sb.install('shScript', 'case19');
  sb.run('heal', 'claude');
  for (const file of ['hooks/hooks.json', join('_hooks', MAP_FILE)]) {
    assertLacks(join(plugin, file), '//');
    assertLacks(join(plugin, file), '\\\\');
  }
});

test('CASE-06: a v1 installed_plugins.json is enumerated too', (sb) => {
  const plugin = sb.install('shScript', 'case06');
  sb.downgradeRegistry();
  sb.run('heal', 'claude');
  assert(hookMap(plugin).check, 'a v1 registry should enumerate the same plugins');
});

test('CASE-12: only the registered install path is patched', (sb) => {
  sb.install('shScript', 'case12-active');
  const stale = sb.stage('shScript', 'case12-old-version');
  const before = read(join(stale, 'hooks/hooks.json'));
  sb.run('heal', 'claude');
  assert(read(join(stale, 'hooks/hooks.json')) === before, 'a cached version the registry does not list must be left alone');
  assert(!existsSync(join(stale, '_hooks')), 'and must not gain a hook directory');
});

test('CASE-13: a plugin update that reverts hooks.json is re-patched', (sb) => {
  const plugin = sb.install('shScript', 'case13');
  const hooks = join(plugin, 'hooks/hooks.json');
  sb.run('heal', 'claude');
  const patched = read(hooks);
  writeFileSync(hooks, read(hooks + '.bak'));   // what a /plugin update does
  sb.run('heal', 'claude');
  assert(read(hooks) === patched, 'the next run should restore the patch');
});

test('CASE-08: a missing-binary hook gets a dependency-checked descriptor', (sb) => {
  const plugin = sb.install('bareMissing', 'case08');
  sb.run('heal', 'claude');
  const entries = Object.values(hookMap(plugin));
  assert(entries.length === 1, 'expected exactly one entry, got: ' + JSON.stringify(entries));
  assert(entries[0].requires === 'wh-test-nonexistent-binary-xyz',
    'the dependency is re-checked at run time, not decided at patch time: ' + JSON.stringify(entries[0]));
  assert(entries[0].command.includes('--check'),
    'and the original command survives whole: ' + entries[0].command);
  healthy(sb, 'claude');
});

test('an already-healthy plugin is left untouched', (sb) => {
  const plugin = sb.install('shScript', 'idempotent');
  sb.run('heal', 'claude');
  const before = read(join(plugin, 'hooks/hooks.json'));
  const { out } = sb.run('heal', 'claude');
  assert(read(join(plugin, 'hooks/hooks.json')) === before, 'a second run should change nothing');
  assert(!out.includes('patched'), 'a second run should report no work: ' + out);
});

// -- settings.json ------------------------------------------------------

test('CASE-20: a backslash path in a settings.json hook is rewritten', (sb) => {
  writeSettings(sb, 'node C:\\Users\\<name>\\hook.js');
  sb.run('heal', 'claude');
  assertContains(sb.settingsFile, 'C:/Users/<name>/hook.js');
  assertLacks(sb.settingsFile, 'Users\\<name>');
  assert(existsSync(sb.settingsFile + '.winhooks.bak'), 'the original settings.json should be backed up');
});

test('CASE-23: a bare interpreter in a settings.json hook gains an absolute path', (sb) => {
  writeSettings(sb, 'node C:/Users/<name>/hook.js');
  sb.run('heal', 'claude');
  const command = JSON.parse(read(sb.settingsFile)).hooks.SessionStart[0].hooks[0].command;
  assert(/^"[^"]+node[^"]*" /.test(command), 'expected a quoted absolute node, got: ' + command);
  assertContains(sb.settingsFile, 'C:/Users/<name>/hook.js');
});

// -- Verification and repair -------------------------------------------

test('CASE-15: verify reports what the scanner cannot see', (sb) => {
  sb.install('recursiveWrapper', 'case15');
  const out = statusOf(sb);
  assert(!out.includes('incompatible'), 'the scanner sees an already-patched command, so it reports nothing: ' + out);
  assert(out.includes('recursive_wrapper'), 'verify is the pass that must catch it: ' + out);
});

test('CASE-16: a missing hook entry is rebuilt from hooks.json.bak', (sb) => {
  const plugin = sb.install('entryMissing', 'case16');
  assert(!existsSync(join(plugin, '_hooks', MAP_FILE)), 'fixture should start with no descriptor at all');
  sb.run('heal', 'claude');
  const entry = hookMap(plugin)['my-hook'];
  assert(entry.exec === 'bash' && entry.target === 'hooks/my-hook.sh',
    'expected the pre-patch command recovered: ' + JSON.stringify(entry));
  healthy(sb, 'claude');
});

test('CASE-22: a self-recursive script is neutralized to a no-op', (sb) => {
  const plugin = sb.install('recursiveWrapper', 'case22');
  const script = join(plugin, 'hooks/broken-hook.py');
  assertContains(script, 'python3 broken-hook.py');
  sb.run('heal', 'claude');
  // Measured, not assumed: the obvious "#!/bin/bash\\nexit 0" is a SyntaxError
  // under both interpreters the symptom names, so it left the hook broken.
  assert(read(script) === '#!/bin/sh\n',
    'expected the body that is a no-op under sh, python and node alike, got: ' + JSON.stringify(read(script)));
  healthy(sb, 'claude');
});

test('CASE-24: an entry naming the interpreter is rebuilt from the backup', (sb) => {
  const plugin = sb.install('brokenWrapper', 'case24');
  assert(hookMap(plugin)['session-start'].target === 'bash', 'fixture should start pointing at the interpreter');
  sb.run('heal', 'claude');
  const entry = hookMap(plugin)['session-start'];
  assert(entry.target === 'hooks/session-start.sh', 'expected the real script back: ' + JSON.stringify(entry));
  healthy(sb, 'claude');
});

test('CASE-17: an unparseable hooks.json is reported, not swallowed', (sb) => {
  sb.install('invalidJson', 'case17');
  const { out } = sb.run('heal', 'claude');
  assert(out.includes('not valid JSON'), 'the failure must reach stderr: ' + out);
  assert(statusOf(sb).includes('json_invalid'), 'and must still be reported afterwards');
});

test('CASE-27: a stale run-hook.cmd is refreshed from the shipped template', (sb) => {
  const plugin = sb.install('shScript', 'case27');
  const cmd = join(plugin, '_hooks/run-hook.cmd');
  mkdirSync(join(plugin, '_hooks'), { recursive: true });
  writeFileSync(cmd, '@echo off\nrem STALE\n');
  sb.run('heal', 'claude');
  assertLacks(cmd, 'STALE');
  assertContains(cmd, 'WH_NODE_EXE');
  // The dispatcher is two files now, and a refresh that moved only one of them
  // would leave a batch half starting a run.mjs that is missing or older.
  assertContains(join(plugin, '_hooks/run.mjs'), read(join(REPO, 'hooks/run.mjs')));
});

test('CASE-27: a stale dispatcher is caught by verify when setup never runs', (sb) => {
  const plugin = sb.install('staleDispatcher', 'case27stale');
  // Nothing about this plugin is incompatible, so the patcher walks past it and
  // the refresh in setup never happens. Reporting it is verify\'s job alone, and
  // the read-only status path has to see it too or the machine looks healthy.
  const before = statusOf(sb);
  assert(before.includes('cmd_missing'), 'status must report the stale dispatcher: ' + before);
  sb.run('heal', 'claude');
  assertContains(join(plugin, '_hooks/run.mjs'), read(join(REPO, 'hooks/run.mjs')));
  assertContains(join(plugin, '_hooks/run-hook.cmd'), read(join(REPO, 'hooks/run-hook.cmd')));
  healthy(sb, 'claude');
});

test('CASE-34: heal removes the wrappers the descriptor map replaced', (sb) => {
  const plugin = sb.install('orphanWrapper', 'case34');
  const before = statusOf(sb);
  assert(before.includes('wrapper_orphan'), 'status must report a file nothing dispatches: ' + before);

  sb.run('heal', 'claude');
  const left = readdirSync(join(plugin, '_hooks')).sort().join(',');
  assert(left === [...DISPATCHER_FILES, MAP_FILE].sort().join(','),
    'the hook directory should hold only what win-hooks owns, got: ' + left);
  healthy(sb, 'claude');
});

test('CASE-34: a hooks.json that will not parse prunes nothing', (sb) => {
  const plugin = sb.install('orphanWrapper', 'case34guard');
  const hooks = join(plugin, 'hooks/hooks.json');
  writeFileSync(hooks, read(hooks).replace(/}\n$/, ''));
  sb.run('heal', 'claude');
  assert(existsSync(join(plugin, '_hooks/session-start')),
    'an unknown reachable set must leave every file where it is');
});

// -- State directory and the per-prompt guard --------------------------

test('CASE-11: every heal records its own install path for the slash commands', (sb) => {
  sb.install('shScript', 'case11');
  sb.run('heal', 'claude');
  assertContains(sb.state('root'), REPO);
});

test('CASE-25: every heal leaves a heartbeat line on disk', (sb) => {
  sb.install('shScript', 'case25');
  const { out } = sb.run('heal', 'claude');
  const log = read(sb.state('last-run.log')).trim().split('\n');
  assert(log.length === 1, 'expected exactly one heartbeat, got: ' + log.length);
  for (const field of ['dur=', 'plugins=', 'patched=', 'settings=', 'fixed=', 'issues=']) {
    assert(log[0].includes(field), 'heartbeat is missing ' + field + ': ' + log[0]);
  }
  assert(!out.includes('dur='), 'the heartbeat belongs on disk, not in the output');
});

test('--changed-only skips when no plugin hooks changed', (sb) => {
  sb.install('shScript', 'guard');
  sb.run('heal', 'claude');
  const { out } = sb.run('heal', 'claude', '--changed-only');
  assert(out.trim() === '', 'the hot path should be silent, got: ' + out);
});

test('CASE-26: the hot path enumerates nothing when nothing changed', (sb) => {
  sb.install('shScript', 'cost', 'codex');
  sb.run('heal', 'codex');
  const before = sb.codexCalls();
  assert(before > 0, 'the full run should have enumerated at least once');
  sb.run('heal', 'codex', '--changed-only');
  assert(sb.codexCalls() === before, 'the guard must not shell out to enumerate plugins');
});

test('CASE-26: the hot path still heals a newly installed plugin', (sb) => {
  sb.install('shScript', 'first');
  sb.run('heal', 'claude');
  const plugin = sb.install('entryMissing', 'second');
  sb.run('heal', 'claude', '--changed-only');
  assert(hookMap(plugin)['my-hook'], 'a plugin installed after the stamp should still be healed');
});

// -- Dispatch ----------------------------------------------------------

test('CASE-29: a PATH bash that cannot read Windows paths is refused', (sb) => {
  // where.exe stands in for a bash on PATH that cannot run the script. Name
  // resolution accepts it, so only the functional probe can reject it - and
  // WSL's launcher fails that same probe, because `test -f` on a Windows path
  // is false inside the guest. That is why the check is a probe and not a
  // blacklist of the two paths WSL happens to install to.
  const decoy = join(sb.dir, 'bash.exe');
  copyFileSync(join(process.env.SystemRoot || 'C:\\Windows', 'System32/where.exe'), decoy);
  const refused = sb.dispatch('hello', { path: sb.dir });
  assert(refused.status === 0, 'a refusal is still fail-safe: ' + refused.status);
  assert(refused.err.includes('no bash that can run'), 'and it must say so: ' + refused.err);
  assert(refused.out === '', 'nothing should have run: ' + refused.out);

  rmSync(decoy);
  const dispatched = sb.dispatch('hello', { path: 'C:\\Program Files\\Git\\bin' });
  assert(dispatched.out === 'ran', 'a bash that can read the script must be used: ' + JSON.stringify(dispatched));
});

// -- Codex -------------------------------------------------------------
//
// Codex keeps the portable `command` and adds `commandWindows`. This guards
// the CASE-09-parity regression where a python hook exec'd the bare .py.

// Codex hooks name the root PLUGIN_ROOT, not CLAUDE_PLUGIN_ROOT.
const installCodexPython = (sb, name) => {
  const plugin = sb.install('barePython', name, 'codex');
  const hooks = join(plugin, 'hooks/hooks.json');
  writeFileSync(hooks, read(hooks).replace(/CLAUDE_PLUGIN_ROOT/g, 'PLUGIN_ROOT'));
  return { plugin, hooks };
};

test('CASE-28: a Codex python3 hook gains commandWindows and a real descriptor', (sb) => {
  const { plugin, hooks } = installCodexPython(sb, 'codexdemo');
  sb.run('heal', 'codex');
  assertContains(hooks, '"commandWindows"');
  assertContains(hooks, '"command"');
  const entry = hookMap(plugin, '_codex_hooks').x;
  assert(entry.target === 'hooks/x.py' && /[\\/]/.test(entry.exec || ''),
    'a Codex python hook gets the same probed interpreter as Claude: ' + JSON.stringify(entry));
  healthy(sb, 'codex');
});

test('CASE-28: a deleted Codex descriptor is rebuilt from the backup', (sb) => {
  const { plugin } = installCodexPython(sb, 'codexrebuild');
  sb.run('heal', 'codex');
  rmSync(join(plugin, '_codex_hooks', MAP_FILE));
  sb.run('heal', 'codex');
  const entry = hookMap(plugin, '_codex_hooks').x;
  assert(entry.target === 'hooks/x.py', 'the entry should be recreated: ' + JSON.stringify(entry));
});

// Every commandWindows in a hooks file, read as data rather than matched as
// text - the field is JSON-escaped, so backslashes do not survive a substring
// assertion intact.
const codexPatches = (file) =>
  [...eachHook(JSON.parse(read(file)))].map(({ hook }) => hook.commandWindows).filter(Boolean);

test('CASE-31: a Codex command opens with a token every dispatcher executes', (sb) => {
  const { hooks } = installCodexPython(sb, 'codexdispatch');
  sb.run('heal', 'codex');
  const generated = codexPatches(hooks);
  assert(generated.length > 0, 'heal should have written a commandWindows');
  for (const command of [...generated, ...codexPatches(join(REPO, 'hooks/codex-hooks.json'))]) {
    assert(isDispatchable(command, HOSTS.codex.dispatchers),
      'a leading quoted path is a PowerShell parse error: ' + command);
  }
  healthy(sb, 'codex');
});

test('CASE-31: a patch written before the prefix existed is re-derived', (sb) => {
  const { hooks } = installCodexPython(sb, 'codexstale');
  sb.run('heal', 'codex');
  writeFileSync(hooks, read(hooks).replace(/cmd \/c /g, ''));
  sb.run('heal', 'codex');
  for (const command of codexPatches(hooks)) {
    assert(/^cmd \/c /.test(command), 'a stale patch should be rewritten, got: ' + command);
  }
});

// The class behind CASE-31: a host declares the shells that may dispatch what
// it emits, and the reference the engine generates has to run under all of
// them. Proven by executing it rather than by matching its text, and only
// against shells that come from Windows itself, so the gate means the same
// thing on any Windows machine rather than on the one that ran it.
test('CASE-31: every host emits a reference its own dispatchers can run', (sb) => {
  // A space in the plugin root - the case the rejected short-path fix lost.
  const root = join(sb.dir, 'plugin root');

  for (const host of Object.values(HOSTS)) {
    const hookDir = join(root, host.hookDir);
    mkdirSync(hookDir, { recursive: true });
    // Exits non-zero when it receives no argument, so a pass proves the
    // arguments arrived rather than merely that some shell started.
    writeFileSync(join(hookDir, 'run-hook.cmd'),
      '@echo off\r\nif "%~1"=="" exit /b 9\r\necho ran %*\r\nexit /b 0\r\n');

    const command = host.hookRef('probe', '--flag').replace(/\$\{\w*PLUGIN_ROOT\}/g, root);
    for (const shell of host.dispatchers) {
      for (const r of dispatchThrough(shell, command)) {
        assert(r.status === 0, host.id + ' emits a command ' + r.name + ' cannot run: '
          + command + '\n        ' + r.out);
      }
    }
  }
});

// The user layer, replayed from the form that failed on 2026-12-02: a hook in
// ~/.codex/hooks.json opening with a quoted node.exe, which cmd.exe runs and
// Codex's PowerShell session shell rejects with a ParserError, exit 1, before
// node starts. Proven by running the repaired command under every shell Codex
// may dispatch it through.
test('CASE-31: a user hooks.json command opening with a quoted path runs under every shell after patch', (sb) => {
  sb.install('shScript', 'case31user', 'codex');
  const script = join(sb.dir, 'user hook', 'gate-hook.mjs').replace(/\\/g, '/');
  mkdirSync(dirname(script), { recursive: true });
  writeFileSync(script, "console.log('gate ran ' + process.argv.slice(2).join('|'));\n");
  const command = '"' + process.execPath.replace(/\\/g, '/') + '" "' + script + '" --flag';
  const file = join(sb.home, '.codex/hooks.json');
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, JSON.stringify({
    hooks: { UserPromptSubmit: [{ hooks: [{ type: 'command', command, timeout: 10 }] }] },
  }, null, 2));
  assert(dispatchThrough('powershell', command).every((r) => r.status !== 0),
    'the replayed form should fail under PowerShell before the repair');

  const status = statusOf(sb, 'codex');
  assert(status.includes('quoted_command') && !status.includes('healthy'),
    'status must name the user hook and not call the host healthy, got:\n' + status);

  const patched = sb.run('patch', 'codex').out;
  assert(patched.includes('trust them again in /hooks'), 'patch must say the changed file needs trusting again:\n' + patched);
  assert(patched.split('after repair')[1]?.includes('healthy'), 'and be healthy after repair:\n' + patched);
  const hook = JSON.parse(read(file)).hooks.UserPromptSubmit[0].hooks[0];
  assert(hook.command === command, 'the portable command must stay as written, got: ' + hook.command);
  for (const shell of HOSTS.codex.dispatchers) {
    for (const r of dispatchThrough(shell, hook.commandWindows)) {
      assert(r.status === 0 && r.out.includes('gate ran --flag'),
        r.name + ' cannot run the repaired command ' + hook.commandWindows + '\n        ' + r.out);
    }
  }
  assert(!sb.run('patch', 'codex').out.includes('/hooks'), 'a repaired file needs no second repair');
});

test('CASE-31: a quoted-path hook inline in config.toml is reported, never rewritten', (sb) => {
  sb.install('shScript', 'case31toml', 'codex');
  const toml = join(sb.home, '.codex/config.toml');
  mkdirSync(dirname(toml), { recursive: true });
  const body = [
    '[[hooks.PreToolUse]]', 'matcher = "^Bash$"', '',
    '[[hooks.PreToolUse.hooks]]', 'type = "command"',
    'command = "\\"C:/Program Files/nodejs/node.exe\\" \\"C:/hooks/pre.mjs\\""', '',
  ].join('\n');
  writeFileSync(toml, body);
  const out = sb.run('patch', 'codex').out;
  assert(read(toml) === body, 'win-hooks must never write config.toml (CASE-33)');
  assert(/quoted_command\s+config\.toml line 4\s+edit by hand: commandWindows = "cmd --% \/d \/s \/c/.test(out),
    'patch must name the inline hook and the command to set, got:\n' + out);
});

// -- The merged patch verb ---------------------------------------------

// A hook whose happy path is silent is indistinguishable from a hook the host
// never dispatched, and the run log cannot tell them apart either: a manual
// repair writes the same line. So one surface says so out loud - stdout at
// session start, which both hosts inject into the session as it stands - and
// every other surface stays silent, because a UserPromptSubmit hook's stdout
// lands in the model's context on every prompt.
test('CASE-32: session start announces the run, and nothing else writes to stdout', (sb) => {
  sb.install('shScript', 'case32');

  const quiet = sb.run('heal', 'claude');
  assert(quiet.stdout.trim() === '', 'a plain heal must leave stdout empty, got: ' + quiet.stdout);

  const loud = sb.run('heal', 'claude', '--announce');
  assert(/^win-hooks: /m.test(loud.stdout), 'an announced heal must report the run: ' + loud.stdout);
  assert(loud.stdout.includes('hook file(s)'), 'and say what was scanned: ' + loud.stdout);

  // Healing every host in one invocation announces each of them, so a session
  // that repaired two hosts cannot read as though it repaired one.
  const both = sb.run('heal', '--announce');
  assert(both.stdout.split('\n').filter((l) => l.includes('hook file(s)')).length === 2,
    'every host must announce its own run: ' + both.stdout);

  // The shipped manifests are what actually decide this, per host and event.
  for (const name of ['hooks/hooks.json', 'hooks/codex-hooks.json']) {
    const data = JSON.parse(read(join(REPO, name)));
    for (const { event, hook } of eachHook(data)) {
      const announced = (hook.command + ' ' + (hook.commandWindows || '')).includes('--announce');
      assert(announced === (event === 'SessionStart'),
        name + ' ' + event + ' should ' + (event === 'SessionStart' ? '' : 'not ') + 'announce');
    }
  }
});

// Codex skips an untrusted hook in silence, so the tempting repair is to write
// the trust hash back. A tool that can trust itself is a supply-chain hole, and
// a sentence in docs/cases/plugin-discovery-and-hosts.md does not survive the
// next session that meets the symptom - so the ban is a gate over the shipped bytes.
test('CASE-33: nothing shipped can grant win-hooks its own Codex hook trust', () => {
  const shipped = ['bin/win-hooks.mjs', 'hooks/run.mjs', 'hooks/run-hook.cmd',
    ...readdirSync(join(REPO, 'src')).map((f) => 'src/' + f)];
  for (const rel of shipped) {
    const body = read(join(REPO, rel));
    assert(!body.includes('trusted_hash'), rel + ' must never write a Codex trust hash');
    assert(!body.includes('hooks.state'), rel + ' must never touch Codex hook trust state');
  }

  // config.toml is named in one module, as a path whose mtime is watched
  // (CASE-26) and a file whose inline hooks are read (CASE-31), and that module
  // cannot write at all.
  const named = shipped.filter((rel) => read(join(REPO, rel)).includes('config.toml'));
  assert(named.length === 1 && named[0] === 'src/hosts.mjs',
    'only the host descriptor may name config.toml, got: ' + named.join(', '));
  const hosts = read(join(REPO, 'src/hosts.mjs'));
  assert(!/writeText|writeJson|writeFileSync|appendFileSync/.test(hosts),
    'src/hosts.mjs reads the Codex registry and must never write it');
});

// How many times the engine has run a repair: every heal appends one line.
const healRuns = (sb) => {
  try {
    return read(sb.state('last-run.log')).split('\n').filter(Boolean).length;
  } catch {
    return 0;
  }
};

test('CASE-30: patch repairs a broken plugin and reports healthy in one run', (sb) => {
  const plugin = sb.install('shScript', 'case30broken');
  const { out } = sb.run('patch', 'claude');
  assert(out.includes('incompatible'), 'the report must show what was wrong first: ' + out);
  assert(out.includes('healthy'), 'and prove it is fixed afterwards: ' + out);
  assertContains(join(plugin, 'hooks/hooks.json'), '_hooks/run-hook.cmd');
});

test('CASE-30: patch on a healthy host reports without repairing', (sb) => {
  sb.install('shScript', 'case30healthy');
  sb.run('heal', 'claude');
  const before = healRuns(sb);
  const { out } = sb.run('patch', 'claude');
  assert(out.includes('healthy'), 'a healthy host still gets a report: ' + out);
  assert(healRuns(sb) === before, 'a healthy host must not be repaired again: ' + before + ' -> ' + healRuns(sb));
});

// -- Stale plugin roots (Codex) ----------------------------------------

// A Codex cache laid out the way a marketplace upgrade run by another Codex
// process leaves it on Windows: the new version installed beside the old one,
// and the old one emptied but still on disk because a live session holds it.
// The repair takes the version born last for the one installed last, and
// Windows stamps a directory's birth from a clock that ticks about every
// 16 ms, so each version is staged only once that clock has passed every
// version before it: staged back to back, two tied and the repair took the
// older one.
function stageCodexCache(sb, version, { emptied = false } = {}) {
  const root = join(sb.home, '.codex/plugins/cache/mkt/demo', version);
  const siblings = existsSync(dirname(root)) ? readdirSync(dirname(root)) : [];
  const born = Math.max(0, ...siblings.map((v) => lstatSync(join(dirname(root), v)).birthtimeMs));
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, Math.max(0, born + 17 - Date.now()));
  mkdirSync(root, { recursive: true });
  if (emptied) return root;
  mkdirSync(join(root, '.codex-plugin'), { recursive: true });
  writeFileSync(join(root, '.codex-plugin/plugin.json'), JSON.stringify({ name: 'demo', version }));
  mkdirSync(join(root, 'components/check/dist'), { recursive: true });
  writeFileSync(join(root, 'components/check/dist/cli.js'), "console.log('ran " + version + "');\n");
  return root;
}

// What a live session's hook does: run a script under the root it loaded.
const runFrom = (root) => spawnSync(process.execPath, [join(root, 'components/check/dist/cli.js')], { encoding: 'utf8' });

// Codex refuses a reparse point at or inside a plugin root (CASE-39), so a
// restored root must hold real files and directories at every depth.
function assertNoReparsePoint(dir) {
  assert(!lstatSync(dir).isSymbolicLink(), 'a restored root must not be a link: ' + dir);
  for (const name of readdirSync(dir)) {
    const path = join(dir, name);
    const st = lstatSync(path);
    assert(!st.isSymbolicLink(), 'a restored root must hold no link at any depth: ' + path);
    if (st.isDirectory()) assertNoReparsePoint(path);
  }
}

test('CASE-35: a version directory a live session still runs from is restored from the installed one', (sb) => {
  sb.install('shScript', 'case35', 'codex');
  sb.run('heal', 'codex');
  const whole = stageCodexCache(sb, '0.9.0');
  const stale = stageCodexCache(sb, '1.0.0', { emptied: true });
  const installed = stageCodexCache(sb, '1.1.0');
  assert(runFrom(stale).status !== 0, 'the emptied root should fail before the repair');

  // The hot path, since the upgrade moved nothing the per-prompt guard watches.
  const { out } = sb.run('heal', 'codex', '--changed-only');
  const after = runFrom(stale);
  assert(after.status === 0 && after.stdout.includes('ran 1.1.0'),
    'the session\'s hook should run the installed version, got ' + after.status + ': ' + after.stderr);
  assert(out.includes('demo/1.0.0'), 'the repair should be reported, got: ' + out);
  assertNoReparsePoint(stale);
  assert(!lstatSync(join(whole, 'components')).isSymbolicLink(), 'a version left whole must stay untouched');
  assert(!sb.run('heal', 'codex', '--changed-only').out.includes('demo/1.0.0'), 'a restored root needs no second repair');

  // The next upgrade removes the version the links point at.
  rmSync(installed, { recursive: true, force: true });
  stageCodexCache(sb, '1.2.0');
  sb.run('heal', 'codex', '--changed-only');
  assert(runFrom(stale).stdout.includes('ran 1.2.0'), 'the copy should follow the newly installed version');
});

// -- Removed plugin roots (both hosts) ---------------------------------

// win-hooks itself, installed into a host's plugin cache the way the host
// installs it: one directory per version, the manifest directory marking it
// as installed. Its own sessions' hooks name the root it was loaded from.
const CACHE_OF = { codex: ['.codex/plugins/cache', '.codex-plugin'], claude: ['.claude/plugins/cache', '.claude-plugin'] };
const sandboxCodex = (sb) => ({ ...HOSTS.codex, cacheDir: join(sb.home, CACHE_OF.codex[0]), stateDir: join(sb.home, '.codex/win-hooks') });

function stageWinHooks(sb, host, version, { plugin = 'win-hooks/win-hooks', dir = '' } = {}) {
  const [cache, manifest] = CACHE_OF[host];
  const root = join(sb.home, cache, plugin, version);
  for (const part of ['bin', 'src', 'hooks']) cpSync(join(REPO, part), join(root, dir, part), { recursive: true });
  mkdirSync(join(root, manifest), { recursive: true });
  writeFileSync(join(root, manifest, 'plugin.json'), JSON.stringify({ name: plugin.split('/')[1], version }));
  return root;
}

// What an open session does on its next prompt: run the hook command it
// loaded, under the root that command names, through cmd.exe.
const replayHook = (sb, root, ...args) => spawnSync(join(process.env.SystemRoot || 'C:\\Windows', 'System32/cmd.exe'),
  ['/d', '/s', '/c', '"cmd /c "' + join(root, 'hooks/run-hook.cmd') + '" win-hooks ' + args.join(' ') + '"'],
  { encoding: 'utf8', windowsHide: true, windowsVerbatimArguments: true,
    env: { ...process.env, HOME: sb.home, USERPROFILE: sb.home, PATH: sb.dir + ';' + process.env.PATH } });

for (const host of ['codex', 'claude']) {
  test('CASE-36: a ' + host + ' root an upgrade removed whole is restored by heal and patch', (sb) => {
    sb.install('shScript', 'case36', host);
    const hostArgs = host === 'codex' ? ['codex'] : [];
    const old = stageWinHooks(sb, host, '1.0.0');
    sb.runAt(old, 'heal', ...hostArgs, '--announce');

    // The upgrade: the next version installed, the loaded one removed whole.
    const installed = stageWinHooks(sb, host, '1.1.0');
    rmSync(old, { recursive: true, force: true });

    const status = sb.runAt(installed, 'status', host).out;
    assert(!status.includes('healthy') && status.includes('1.0.0'),
      'status must name the missing root and not call the host healthy, got:\n' + status);

    const healed = sb.runAt(installed, 'heal', ...hostArgs, '--changed-only').out;
    assert(healed.includes('1.0.0'), 'the restore should be reported, got: ' + healed);
    for (const args of [['--changed-only'], ['--announce']]) {
      const r = replayHook(sb, old, 'heal', ...hostArgs, ...args);
      assert(r.status === 0, 'the session\'s hook should run the installed version, got '
        + r.status + ': ' + r.stdout + r.stderr);
    }
    assertNoReparsePoint(old);

    // The host's cleanup removes it again; a person's patch puts it back.
    rmSync(old, { recursive: true, force: true });
    assert(existsSync(join(installed, 'src/heal.mjs')), 'removing a restored root must not follow its links');
    const patched = sb.runAt(installed, 'patch', host).out;
    assert(/missing root.*1\.0\.0/.test(patched) && /restored.*1\.0\.0/.test(patched),
      'patch must name the missing root and its restore, got:\n' + patched);
    assert(patched.split('after repair')[1]?.includes('healthy'), 'and be healthy after repair:\n' + patched);
    assert(replayHook(sb, old, 'heal', ...hostArgs, '--changed-only').status === 0, 'patch should restore it too');
  });
}

test('CASE-36: a SessionStart restores both hosts after successive agenv upgrades without rolling back their pointers', (sb) => {
  const install = (host, version) => join(stageWinHooks(sb, host, version, {
    plugin: 'show-me-the-env/agenv', dir: 'plugins/win-hooks',
  }), 'plugins/win-hooks');
  const hosts = ['claude', 'codex'];
  // Keep host enumeration inside the sandbox even on a real SessionStart.
  sb.install('shScript', 'case36agenv', 'codex');
  const original = Object.fromEntries(hosts.map((host) => [host, install(host, '1.0.0')]));
  sb.runAt(original.codex, 'heal', 'codex', '--announce');
  let current = original;
  for (const version of ['1.1.0', '1.2.0']) {
    for (const root of new Set([...Object.values(original), ...Object.values(current)])) {
      rmSync(join(root, '../..'), { recursive: true, force: true });
    }
    current = Object.fromEntries(hosts.map((host) => [host, install(host, version)]));
    assert(replayHook(sb, original.codex, 'heal', 'codex').status !== 0, 'host cleanup should break the old hook before repair');
    sb.runAt(current.codex, 'heal', 'codex', '--announce');
    for (const host of hosts) {
      assert(existsSync(join(original[host], 'hooks/run-hook.cmd')), host + ' root must be restored by SessionStart');
      assertNoReparsePoint(join(original[host], '../..'));
      const args = host === 'codex' ? ['codex'] : [];
      assert(replayHook(sb, original[host], 'heal', ...args, '--announce').status === 0, 'the old session must work again');
      const pointer = read(join(sb.home, '.' + host, 'win-hooks/root')).trim();
      assert(pointer === current[host].replace(/\\/g, '/'), host + ' pointer must name the real install, got ' + pointer);
    }
  }
});

test('CASE-40: a resident repair restores the exact approved bundle after an upgrade', (sb) => {
  const result = spawnSync(process.execPath, [join(REPO, 'test/watch-probe.mjs'), sb.home], {
    encoding: 'utf8', windowsHide: true, timeout: 20_000,
  });
  assert(result.status === 0, result.error?.message ?? result.stdout + result.stderr);
});

test('CASE-36: another plugin\'s version directory removed whole is restored', (sb) => {
  sb.install('shScript', 'case36b', 'codex');
  const old = stageCodexCache(sb, '1.0.0');
  sb.run('heal', 'codex');
  // The upgrade: the next version installed, the loaded one removed whole.
  stageCodexCache(sb, '1.1.0');
  rmSync(old, { recursive: true, force: true });
  assert(runFrom(old).status !== 0, 'the removed root should fail before the repair');
  const status = sb.run('status', 'codex').out;
  assert(!status.includes('healthy') && status.includes('demo') && status.includes('1.0.0'),
    'status must name the missing version and not say healthy, got:\n' + status);
  sb.run('heal', 'codex', '--changed-only');
  const after = runFrom(old);
  assert(after.status === 0 && after.stdout.includes('ran 1.1.0'), 'the hook should run the installed version, got ' + after.stderr);
  assertNoReparsePoint(old);
});

test('CASE-36: an aged legacy record with no host process restores nothing', (sb) => {
  const installed = stageWinHooks(sb, 'codex', '1.1.0');
  const gone = join(dirname(installed), '1.0.0').replace(/\\/g, '/');
  mkdirSync(join(sb.home, '.codex/win-hooks'), { recursive: true });
  writeFileSync(join(sb.home, '.codex/win-hooks/roots.json'),
    JSON.stringify({ [gone]: new Date(Date.now() - 8 * 86400000).toISOString() }));
  restoreStaleRoots(sandboxCodex(sb), { processStart: () => Infinity });
  assert(!existsSync(gone), 'an aged record with no possible holder must not be restored');
});

test('CASE-36: a long-idle session keeps its root across another install and newer sessions do not pin it', (sb) => {
  const host = sandboxCodex(sb);
  const now = Date.now();
  const day = 86400000;
  const sessionStart = now - 10 * day;
  const beforeUpgrade = now - 9 * day;
  const firstUpgrade = now - 8 * day;
  const original = stageCodexCache(sb, '1.0.0');
  restoreStaleRoots(host, { now: beforeUpgrade, processStart: () => sessionStart });
  let installed = stageCodexCache(sb, '1.1.0');
  rmSync(original, { recursive: true, force: true });
  restoreStaleRoots(host, { now: firstUpgrade, processStart: () => sessionStart });
  assert(runFrom(original).stdout.includes('ran 1.1.0'), 'the first pass must restore the loaded root');

  for (const dir of [original, installed]) rmSync(dir, { recursive: true, force: true });
  installed = stageCodexCache(sb, '1.2.0');
  // A still-running older win-hooks can prune its timestamp file. It does
  // not own the retirement record written by a newer observer.
  writeFileSync(join(host.stateDir, 'roots.json'), '{}');
  restoreStaleRoots(host, { now, processStart: () => sessionStart });
  assert(runFrom(original).stdout.includes('ran 1.2.0'), 'the record must survive past a week while a session can still use it');
  restoreStaleRoots(host, { now, processStart: () => -Infinity });
  assert(existsSync(original), 'an unavailable process table must not delete a root');
  restoreStaleRoots(host, { now, processStart: () => firstUpgrade + day });
  assert(!existsSync(original), 'a session that started after retirement cannot pin the original root');
  assert(existsSync(installed), 'retiring the copy must leave the real install whole');
});

// A skill folder a live session listed at its start, removed or emptied by
// an installer swapping it, while the same skill is still installed in another
// skills root the host does not read (CASE-37).
const SKILL_ROOTS = { claude: ['.claude/skills'], codex: ['.agents/skills', '.codex/skills'] };
const OTHER_ROOT = { claude: '.agents/skills', codex: '.claude/skills' };
const writeSkill = (dir, name) => {
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'SKILL.md'), '---\nname: ' + name + '\ndescription: "x"\n---\n');
};
for (const host of ['claude', 'codex']) {
  test('CASE-37: a ' + host + ' skill path an installer removed or emptied is linked to its other install', (sb) => {
    const listed = join(sb.home, SKILL_ROOTS[host][0], 'swapped');
    const other = join(sb.home, OTHER_ROOT[host], 'swapped');
    writeSkill(listed, 'swapped');
    writeSkill(other, 'swapped');
    const emptied = join(sb.home, SKILL_ROOTS[host][0], 'emptied');
    writeSkill(emptied, 'emptied');
    writeSkill(join(sb.home, OTHER_ROOT[host], 'emptied'), 'emptied');
    const removed = join(sb.home, SKILL_ROOTS[host][0], 'removed');
    writeSkill(removed, 'removed');
    sb.run('heal', host, '--announce');

    rmSync(listed, { recursive: true, force: true });
    rmSync(join(emptied, 'SKILL.md'));
    rmSync(removed, { recursive: true, force: true });
    const status = statusOf(sb, host);
    assert(!status.includes('healthy') && status.includes('swapped') && status.includes('emptied'),
      'status must name the missing skill paths and not call the host healthy, got:\n' + status);
    assert(!status.includes('removed'), 'a skill installed nowhere else was removed on purpose, got:\n' + status);

    const healed = sb.run('heal', host, '--changed-only').out;
    assert(healed.includes('swapped'), 'the restore should be reported, got: ' + healed);
    for (const dir of [listed, emptied]) {
      assert(existsSync(join(dir, 'SKILL.md')), 'the session must read SKILL.md again at ' + dir);
      assert(lstatSync(dir).isSymbolicLink(), 'a restored skill path is a link, never a copy: ' + dir);
    }
    assert(!existsSync(removed), 'a skill removed from every root must stay removed');
    rmSync(listed, { recursive: true, force: true });
    assert(existsSync(join(other, 'SKILL.md')), 'removing a restored skill path must not follow its link');
  });
}

test('CASE-37: an expired skill record restores nothing', (sb) => {
  const gone = join(sb.home, '.claude/skills/old').replace(/\\/g, '/');
  writeSkill(join(sb.home, '.agents/skills/old'), 'old');
  mkdirSync(join(sb.home, '.claude/win-hooks'), { recursive: true });
  writeFileSync(join(sb.home, '.claude/win-hooks/skills.json'),
    JSON.stringify({ [gone]: new Date(Date.now() - 8 * 86400000).toISOString() }));
  sb.run('heal');
  assert(!existsSync(gone), 'an expired record must not be restored');
});


test('CASE-36: versions rank the way Codex ranks them when it picks the one to load', () => {
  const above = [['1.0.109', '1.0.89'], ['5.1.90', '5.1.9'], ['1.0.0', '1.0.0-beta'],
    ['1.0.0-beta.11', '1.0.0-beta.2'], ['0.2.48+codex.2', '0.2.48'], ['0722921e', '0722921d']];
  for (const [high, low] of above) {
    assert(compareVersions(high, low) > 0 && compareVersions(low, high) < 0, high + ' should rank above ' + low);
  }
  assert(compareVersions('1.2.3', '1.2.3') === 0, 'a version ranks equal to itself');
});

// Measured 2026-12-05: show-me-the-env moved from 1.18.0 to 0.96.6, Codex
// removed 1.18.0, and every session still running from it failed its hooks,
// because a root above the installed version was never restored. A junction
// put there by hand made Codex fail the hook with "plugin root is not a
// directory", so the restore is a real directory: a whole copy of the
// installed version, manifest included, since Codex loads the highest version.
test('CASE-36: a recorded root above the installed version is restored as a real copy', (sb) => {
  sb.install('shScript', 'case36down', 'codex');
  const newer = stageCodexCache(sb, '1.0.109');
  sb.run('heal', 'codex');
  // The catalogue moves the plugin back: 1.0.89 installed, 1.0.109 removed whole.
  rmSync(newer, { recursive: true, force: true });
  const installed = stageCodexCache(sb, '1.0.89');
  sb.run('heal', 'codex', '--changed-only');
  const isRealCopy = () => {
    assertNoReparsePoint(newer);
    return existsSync(join(newer, '.codex-plugin/plugin.json'));
  };
  assert(existsSync(newer) && isRealCopy(), 'the root above the install must come back as a real directory holding a copy and its manifest');
  assert(runFrom(newer).stdout.includes('ran 1.0.89'), 'the session\'s hook should run the installed version');
  healthy(sb, 'codex');

  // A junction made in its place by hand is replaced by a real copy.
  rmSync(newer, { recursive: true, force: true });
  symlinkSync(installed, newer, 'junction');
  sb.run('heal', 'codex', '--changed-only');
  assert(isRealCopy(), 'a junction root must be replaced by a real directory');

  // The next install refreshes the copy.
  rmSync(installed, { recursive: true, force: true });
  const next = stageCodexCache(sb, '1.0.90');
  sb.run('heal', 'codex', '--changed-only');
  assert(runFrom(newer).stdout.includes('ran 1.0.90'), 'the copy should follow the newly installed version');

  // A restored root that Codex can still select might be loaded by even a
  // newer process. It only lapses once there are no possible users at all.
  const now = Date.now() + 8 * 86400000;
  restoreStaleRoots(sandboxCodex(sb), { now, processStart: () => now - 60_000 });
  assert(existsSync(newer), 'a newer Codex process might have loaded the alias');
  restoreStaleRoots(sandboxCodex(sb), { now, processStart: () => Infinity });
  assert(!existsSync(newer), 'a copy whose record lapsed must be removed');
  assert(existsSync(join(next, 'components/check/dist/cli.js')), 'removing it must leave the install whole');
});

// Measured 2026-12-02: openai-curated-remote moved visualize back from 1.0.109
// to 1.0.89. Every heal restored 1.0.109 as links, Codex loaded it as the
// highest version, found no plugin.json, and its next startup sync removed it.
test('CASE-36: a links-only root above the installed version that no record names is taken away', (sb) => {
  sb.install('shScript', 'case36shadow', 'codex');
  const installed = stageCodexCache(sb, '1.0.89');
  sb.run('heal', 'codex');
  const newer = join(dirname(installed), '1.0.109');
  mkdirSync(newer);
  symlinkSync(join(installed, 'components'), join(newer, 'components'), 'junction');
  const status = statusOf(sb, 'codex');
  assert(/shadowing root\s+demo\/1\.0\.109/.test(status) && !status.includes('healthy'),
    'status must name the root Codex loads in place of the install, got:\n' + status);
  sb.run('heal', 'codex', '--changed-only');
  assert(!existsSync(newer), 'heal must remove the restored root that shadows the install');
  assert(existsSync(join(installed, 'components/check/dist/cli.js')), 'removing it must not follow its links');
  healthy(sb, 'codex');
});

// win-hooks shipped as the plugin show-me-the-env until it moved into agenv,
// at plugins/win-hooks of the same repository (CASE-38).
for (const host of ['codex', 'claude']) {
  test('CASE-38: a ' + host + ' root of the earlier plugin name is restored from the plugin that carries win-hooks now', (sb) => {
    const hostArgs = host === 'codex' ? ['codex'] : [];
    const old = stageWinHooks(sb, host, '1.18.0', { plugin: 'show-me-the-env/show-me-the-env' });
    sb.runAt(old, 'heal', ...hostArgs, '--announce');
    const now = stageWinHooks(sb, host, '0.97.0', { plugin: 'show-me-the-env/agenv', dir: 'plugins/win-hooks' });
    rmSync(dirname(old), { recursive: true, force: true });

    const healed = sb.runAt(join(now, 'plugins/win-hooks'), 'heal', ...hostArgs, '--changed-only').out;
    assert(healed.includes('1.18.0'), 'the restore should be reported, got: ' + healed);
    assertNoReparsePoint(old);
    const r = replayHook(sb, old, 'heal', ...hostArgs, '--changed-only');
    assert(r.status === 0, 'the session\'s hook should run the win-hooks agenv carries, got ' + r.status + ': ' + r.stdout + r.stderr);
    const roots = JSON.parse(read(join(sb.home, CACHE_OF[host][0], '../../win-hooks/roots.json')));
    assert(Object.keys(roots).some((root) => root.endsWith('/show-me-the-env/agenv/0.97.0')),
      'a heal from a folder inside a version root records the version root, got ' + Object.keys(roots));
  });
}

// Measured 2026-12-05: 0.97.0 restored show-me-the-env/1.18.0 as a real folder
// whose bin, docs, hooks, scripts, src and test were junctions, and Codex failed
// the hook with "unsupported plugin entry type: ...\1.18.0\bin" (CASE-39).
test('CASE-39: a root restored as links by an earlier release becomes a copy with no reparse point at any depth', (sb) => {
  sb.install('shScript', 'case39', 'codex');
  const older = stageCodexCache(sb, '1.0.0');
  const installed = stageCodexCache(sb, '1.1.0');
  // The installed version itself holds a link, which the copy must follow.
  mkdirSync(join(sb.dir, 'case39-shared'));
  writeFileSync(join(sb.dir, 'case39-shared/data.txt'), 'shared\n');
  symlinkSync(join(sb.dir, 'case39-shared'), join(installed, 'shared'), 'junction');
  // What the earlier release left: the old root holding only junctions.
  rmSync(older, { recursive: true, force: true });
  mkdirSync(older);
  symlinkSync(join(installed, 'components'), join(older, 'components'), 'junction');

  const status = statusOf(sb, 'codex');
  assert(/emptied root\s+demo\/1\.0\.0/.test(status) && !status.includes('healthy'),
    'a root holding links must read as broken, got:\n' + status);
  sb.run('heal', 'codex', '--changed-only');
  assertNoReparsePoint(older);
  assert(read(join(older, 'shared/data.txt')) === 'shared\n', 'a link inside the installed version is copied as real files');
  assert(runFrom(older).stdout.includes('ran 1.1.0'), 'the session\'s hook should run the installed version');
  assert(existsSync(join(sb.dir, 'case39-shared/data.txt')), 'replacing the links must not follow them');
  sb.run('heal', 'codex', '--changed-only');
  assert(existsSync(join(older, 'components/check/dist/cli.js')), 'a copy the restore recorded must survive the next heal');
  healthy(sb, 'codex');
});

summarize('win-hooks test suite', {
  'CASE-14': 'a work principle - never repair a machine by hand - not a code path a test can exercise',
});
