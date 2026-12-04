import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { doneScript, FETCH_MS, fetchSession, gatherInputs, launchFile, leaderCheck, loadScript, outStageScript, parseDone, parseLoad, publicRemote, secretFiles, startScript, startSession, statusScript } from '../src/machines/session.mjs';
import { findGit, gitIn } from '../src/git.mjs';
import { run } from '../src/runtime.mjs';

// The runner side of the queue as seen from this machine: the parts decided by their inputs. Every value is invented.
test('load: a runner\'s load line gives its agent CLIs, free memory, live sessions and the skills its sessions can load', () => {
  assert.deepEqual(parseLoad('3 41.5 alpha,beta\r\nSKILLS one,two\r\n'), { running: 3, freeGB: 41.5, names: ['alpha', 'beta'], skills: new Set(['one', 'two']), lowered: 0 });
  assert.deepEqual(parseLoad('0 12 \r\nSKILLS \r\nLOWERED 4\r\n'), { running: 0, freeGB: 12, names: [], skills: new Set(), lowered: 4 });
  assert.equal(parseLoad(''), null, 'an unreachable runner reads as unread');
  const script = loadScript('D:/runner', 'agent.exe');
  assert.match(script, /Name='agent\.exe'/);
  assert.match(script, /-like 'D:\\runner\\agents\\\*'/);
  assert.match(script, /'\*session-run\.mjs\*'/, 'both the earlier and the current wrapper name a live session');
  assert.doesNotMatch(script, /LOWERED/);
  assert.doesNotMatch(loadScript('D:/runner', 'agent.exe', 'Normal'), /LOWERED/, 'Normal lowers nothing');
  const lowering = loadScript('D:/runner', 'agent.exe', 'BelowNormal');
  assert.match(lowering, /-like 'D:\\runner\\\*'/);
  assert.match(lowering, /if \(\$g\.PriorityClass -eq 'Normal'\) \{ \$g\.PriorityClass = 'BelowNormal'/);
  assert.match(lowering, /'LOWERED ' \+ \$low$/);
});

// The queue, agenv run --session --runner <id> and --runner auto all start through startSession, so it refuses the leader itself: a runner
// the settings mark as the leader before anything is sent, and a runner whose ssh answers from a machine the register names as the leader.
test('leader: a session never starts on the leader, by its runner entry or by the machine its ssh reaches', async (t) => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'agenv-session-leader-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const promptFile = path.join(dir, 'prompt.txt');
  writeFileSync(promptFile, 'Do it.\n');
  const fleet = { root: 'C:/runner', agentCli: 'C:/runner/agents/cli/agent.exe', routes: { claude: 'http://127.0.0.1:9' }, token: 'relay', sessionEnv: {}, sessionPath: [], sessionPrompts: {}, cap: 6, leaders: ['MACHINE-L'] };
  const calls = [];
  const io = (answer) => ({ ps: async (tools, host, script) => { calls.push(script); return { ok: true, out: answer + '\r\n', err: '' }; }, scp: async (tools, args) => { calls.push(args); return { ok: true, err: '' }; } });
  const opts = { name: 'unit-one', promptFile, model: 'opus', minutes: 30 };
  const marked = await startSession(fleet, {}, { id: 'RUNNER-L', host: 'runner-l.example', leader: 'its register row lead has role "leader"' }, opts, io('relay 200'));
  assert.deepEqual([marked, calls], [{ ok: false, message: 'RUNNER-L is the leader (its register row lead has role "leader"); no session starts there' }, []]);
  const alias = await startSession(fleet, {}, { id: 'RUNNER-A', host: 'alias.example' }, opts, io('leader MACHINE-L'));
  assert.deepEqual(alias, { ok: false, message: 'RUNNER-A (alias.example) answers as MACHINE-L, the leader in the register; no session starts there' });
  assert.equal(calls.length, 1, 'only the start check ran');
  assert.match(calls[0], /^if \(@\('MACHINE-L'\) -contains \$env:COMPUTERNAME\) \{ 'leader ' \+ \$env:COMPUTERNAME \} elseif \(Test-Path 'C:\/runner\/sessions\/unit-one'\)/);
  assert.equal(leaderCheck([]), '', 'with no leader known the start check is as before');
  assert.equal(leaderCheck(["it's; bad", 'OK-1']), "if (@('OK-1') -contains $env:COMPUTERNAME) { 'leader ' + $env:COMPUTERNAME } else");
});

// 2026-12-05: Grok answers through the same opencodex route as GPT, so a grok session's start check asks that route, not Claude's.
test('route: a gpt or grok session is checked against the opencodex route, any other against the Claude route', async (t) => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'agenv-session-route-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const promptFile = path.join(dir, 'prompt.txt');
  writeFileSync(promptFile, 'Do it.\n');
  const fleet = { root: 'C:/runner', agentCli: 'C:/runner/agents/cli/agent.exe', routes: { claude: 'http://127.0.0.1:9001', gpt: 'http://127.0.0.1:9002' }, token: 'relay', sessionEnv: {}, sessionPath: [], sessionPrompts: {}, cap: 6, leaders: [] };
  const checked = async (model) => {
    const calls = [];
    const io = { ps: async (tools, host, script) => { calls.push(script); return { ok: true, out: 'no cli\r\n', err: '' }; }, scp: async () => ({ ok: true, err: '' }) };
    await startSession(fleet, {}, { id: 'RUNNER-A', host: 'a.example' }, { name: 'unit-one', promptFile, model, minutes: 30 }, io);
    return calls[0];
  };
  assert.match(await checked('xai/grok-4.7'), /127\.0\.0\.1:9002\/v1\/models/);
  assert.match(await checked('grok-4.7'), /127\.0\.0\.1:9002\/v1\/models/);
  assert.match(await checked('gpt-6.2-astra'), /127\.0\.0\.1:9002\/v1\/models/);
  assert.match(await checked('opus'), /127\.0\.0\.1:9001\/v1\/models/);
});

test('leader: the start check\'s leader step is PowerShell that names this machine when it is a leader and passes on otherwise', { skip: process.platform !== 'win32' && 'PowerShell is a Windows program here' }, async () => {
  const powershell = path.join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  const said = async (script) => (await run({ executable: powershell, args: ['-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(script, 'utf16le').toString('base64')], timeoutMs: 60_000 })).stdout.text.trim();
  const here = process.env.COMPUTERNAME ?? os.hostname();
  assert.equal(await said(leaderCheck(['NOT-THIS-ONE', here.toLowerCase()]) + "if ($false) { 'no' } else { 'next check' }"), 'leader ' + here);
  assert.equal(await said(leaderCheck(['NOT-THIS-ONE']) + "if ($true) { 'next check' }"), 'next check');
});

test('priority: a session starts at its runner\'s priority class, and at the default without one', () => {
  assert.match(startScript('node run.mjs', 'D:\\s', 'BelowNormal'), /PriorityClass = \[uint32\]16384 \}; .*ProcessStartupInformation = \[ciminstance\]\$si/);
  assert.match(startScript('node run.mjs', 'D:\\s', 'Idle'), /PriorityClass = \[uint32\]64 /);
  const plain = startScript('node run.mjs', "D:\\it's", null);
  assert.doesNotMatch(plain, /ProcessStartupInformation/);
  assert.match(plain, /CurrentDirectory = 'D:\\it''s'/);
});

test('status: the session list reads the runner\'s sessions folder, or one session by name', () => {
  assert.match(statusScript('D:/runner'), /^Get-ChildItem 'D:\/runner\/sessions' -Directory  -ErrorAction/);
  assert.match(statusScript('D:/runner', "it's"), /-Filter 'it''s'/);
});

test('finished sessions: each session folder with out/DONE and when DONE was written', () => {
  assert.match(doneScript('D:/runner'), /^Get-ChildItem 'D:\/runner\/sessions' -Directory .*'out\/DONE'.*LastWriteTimeUtc\.ToString\('o'\)/);
  assert.deepEqual(parseDone('alpha 2026-01-02T03:04:05.0000000Z\r\nnot a line\r\nbeta 2026-01-02T03:05:00Z\r\n'), [{ name: 'alpha', doneAt: Date.parse('2026-01-02T03:04:05Z') }, { name: 'beta', doneAt: Date.parse('2026-01-02T03:05:00Z') }]);
});

test('origin: a session clone names the public repository, with any user or token in the remote left out', () => {
  assert.equal(publicRemote('https://user:token@git.example.com/team/project.git'), 'https://git.example.com/team/project.git');
  assert.equal(publicRemote('git@git.example.com:team/project.git\n'), 'https://git.example.com/team/project.git');
  assert.equal(publicRemote('ssh://git@git.example.com/team/project'), 'https://git.example.com/team/project.git');
  assert.equal(publicRemote('C:/repos/project'), null);
});

test('inputs: a folder holding a credential, by name or by text, never leaves this machine', (t) => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'agenv-session-inputs-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  mkdirSync(path.join(dir, 'sub'));
  mkdirSync(path.join(dir, 'node_modules'));
  writeFileSync(path.join(dir, 'notes.md'), 'plain notes\n');
  writeFileSync(path.join(dir, 'sub', '.env'), 'X=1\n');
  writeFileSync(path.join(dir, 'sub', 'log.txt'), 'token ghp_' + 'a'.repeat(36) + '\n');
  writeFileSync(path.join(dir, 'node_modules', 'id_rsa'), 'not read\n');
  assert.deepEqual(secretFiles(dir).sort(), ['sub/.env', 'sub/log.txt']);
});

test('launch settings: the wrapper on the runner gets the CLI, the routes, the session environment and the person\'s own prompts', () => {
  const fleet = { agentCli: 'D:/runner/agents/cli/agent.exe', cliVersion: '9.9.9', routes: { claude: 'http://127.0.0.1:9001', gpt: 'http://127.0.0.1:9002' }, token: 'placeholder', sessionEnv: { TOOL_HOME: 'D:\\runner\\tool' }, sessionPath: ['D:\\runner\\bin'], sessionPrompts: { continuePrompt: 'Go on.' } };
  assert.deepEqual(launchFile(fleet, { mode: 'write', model: 'opus', minutes: 60, effort: 'high' }), { mode: 'write', model: 'opus', minutes: 60, effort: 'high', cli: 'D:\\runner\\agents\\cli\\agent.exe', cliVersion: '9.9.9', routes: fleet.routes, token: 'placeholder', env: { TOOL_HOME: 'D:\\runner\\tool' }, pathPrefix: ['D:\\runner\\bin'], continuePrompt: 'Go on.' });
  // With the runner root known, every non-interactive bash of the session sources the guard; a setting the person names still wins.
  assert.deepEqual(launchFile({ ...fleet, root: 'D:/runner' }, { mode: 'write', model: 'opus', minutes: 60 }).env, { BASH_ENV: 'D:/runner/bin/runner-guard.sh', TOOL_HOME: 'D:\\runner\\tool' });
  assert.equal(launchFile({ ...fleet, root: 'D:/runner', sessionEnv: { BASH_ENV: 'D:/own.sh' } }, { mode: 'write', model: 'opus', minutes: 60 }).env.BASH_ENV, 'D:/own.sh');
});

// On 2026-12-03 at 01:33:45 KST a child session on a runner ran `pkill -f "node server.js" || taskkill //F //IM node.exe`; Git Bash had no
// pkill, and taskkill ended every agent session on the machine. The guard a session's bash sources refuses a kill by image name or filter.
// Every kill here names an image no machine runs, so a guard that lets one through still ends nothing: a mutation run of the first version
// of this test, which named node.exe, ended every node process on the machine that ran it.
test('bash guard: taskkill by image name or filter and killall are refused, in the shell and in a child bash', { skip: !existsSync(process.platform === 'win32' ? 'C:/Program Files/Git/bin/bash.exe' : '/bin/bash') && 'no bash here' }, async () => {
  const bash = process.platform === 'win32' ? 'C:/Program Files/Git/bin/bash.exe' : '/bin/bash';
  const guard = path.join(path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1')), '..', 'src', 'machines', 'runner-guard.sh').replaceAll('\\', '/');
  const said = async (script) => (await run({ executable: bash, args: ['-c', script], env: { ...process.env, BASH_ENV: guard }, timeoutMs: 30_000 }));
  const nobody = 'agenv-guard-test-no-such-image';
  for (const kill of ['taskkill //F //IM ' + nobody + '.exe', 'taskkill /f /im ' + nobody + '.exe', 'taskkill.exe //FI "IMAGENAME eq ' + nobody + '.exe"', 'killall ' + nobody]) {
    const r = await said(kill + '; echo rc=$?');
    assert.match(r.stdout.text, /\brc=1\b/, kill);
    assert.match(r.stderr.text, /refused on this shared runner/, kill);
  }
  const child = await said("bash -c 'taskkill //F //IM " + nobody + ".exe; echo child-rc=$?'");
  assert.match(child.stdout.text, /child-rc=1\b/, 'a child bash inherits the guard');
  // A runner's ~/.bashrc may source the guard for login shells, where BASH_ENV is unset: the exported functions still reach a child bash.
  const sourced = await run({ executable: bash, args: ['-c', 'source "' + guard + '"; bash -c \'taskkill //F //IM ' + nobody + '.exe; echo child-rc=$?\''], env: { ...process.env, BASH_ENV: '' }, timeoutMs: 30_000 });
  assert.match(sourced.stdout.text, /child-rc=1\b/, 'a child of a shell that sourced the guard inherits it');
  // A kill by PID reaches the real command: here it finds no such process, or no taskkill at all off Windows, but it is never refused.
  const byPid = await said('taskkill //PID 4294967 //F; echo rc=$?');
  assert.doesNotMatch(byPid.stderr.text, /refused on this shared runner/);
  assert.doesNotMatch(byPid.stdout.text, /rc=1\b/);
});

test('inputs: inputs/<file> comes from the unit\'s repository, an untracked path is copied, a tracked one is left to the checkout only in its own repository, and media and scratch stay here', async (t) => {
  const base = mkdtempSync(path.join(os.tmpdir(), 'agenv-session-gather-'));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const git = await findGit();
  const workspace = path.join(base, 'work'), root = path.join(workspace, 'notes'), repo = path.join(workspace, 'project');
  for (const d of [path.join(root, 'records', 'run', 'cache.local'), path.join(root, 'records', 'run', 'frames'), path.join(root, 'docs'), path.join(repo, '.git')]) mkdirSync(d, { recursive: true });
  writeFileSync(path.join(repo, 'TODO.local.md'), 'ledger\n');
  writeFileSync(path.join(root, 'docs', 'tracked.md'), 'tracked\n');
  writeFileSync(path.join(root, 'records', 'run', 'result.json'), '{}\n');
  writeFileSync(path.join(root, 'records', 'run', 'clip.mp4'), 'video\n');
  writeFileSync(path.join(root, 'records', 'run', 'cache.local', 'key.txt'), 'scratch\n');
  writeFileSync(path.join(root, 'records', 'run', 'frames', 'f1.png'), 'frame\n');
  for (const args of [['init', '--quiet'], ['add', 'docs/tracked.md']]) assert.ok((await gitIn(git, root, args)).ok);
  const fleet = { inputsDir: path.join(base, 'staged'), inputsRoot: root, workspace, skipFolders: ['frames'] };
  const u = { name: 'unit-one', repository: 'project', inputs: ['inputs/TODO.local.md (copy of the ledger)', 'docs/tracked.md', 'records/run/', 'records/missing.json'] };
  const got = await gatherInputs(fleet, { git, env: process.env }, u);
  const dir = path.join(base, 'staged', 'unit-one');
  assert.equal(readFileSync(path.join(dir, 'TODO.local.md'), 'utf8'), 'ledger\n');
  // The unit works in project, whose checkout holds no notes file, so a file notes tracks is copied (sfxgen and coggs units lost
  // RENAME-CONTRACTS.md, IP-SCOPE.md and PRICING.md this way on 2026-12-02 and 12-03).
  assert.equal(readFileSync(path.join(dir, 'docs', 'tracked.md'), 'utf8'), 'tracked\n');
  assert.equal(readFileSync(path.join(dir, 'records', 'run', 'result.json'), 'utf8'), '{}\n');
  for (const left of ['clip.mp4', 'cache.local', 'frames']) assert.equal(existsSync(path.join(dir, 'records', 'run', left)), false, left);
  assert.deepEqual([got.shared, got.skipped], [[], 4]);
  assert.match(readFileSync(path.join(dir, 'SKIPPED.txt'), 'utf8'), /records\/missing\.json \(not found\)/);
  // A unit of the inputs root's own repository already has the tracked file in its checkout.
  await gatherInputs(fleet, { git, env: process.env }, { name: 'unit-two', repository: 'notes', inputs: ['docs/tracked.md', 'records/run/'] });
  const own = path.join(base, 'staged', 'unit-two');
  assert.equal(existsSync(path.join(own, 'docs', 'tracked.md')), false);
  assert.equal(readFileSync(path.join(own, 'records', 'run', 'result.json'), 'utf8'), '{}\n');
});

// A session's work/out can hold a git work tree, node_modules or a link the session made; copied file by file they once held a pass
// nine minutes (20,800 files). The runner stages the rest and the pass copies that once.
test('results: a nested work tree, node_modules and links in work/out stay on the runner, and the rest is staged for one copy', { skip: process.platform !== 'win32' && 'PowerShell and robocopy are Windows programs' }, async (t) => {
  const base = mkdtempSync(path.join(os.tmpdir(), 'agenv-stage-test-'));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const out = path.join(base, 'work', 'out');
  const put = (rel, text = rel) => { mkdirSync(path.dirname(path.join(out, rel)), { recursive: true }); writeFileSync(path.join(out, rel), text); };
  put('result.md'); put('run/log.txt'); put('tool/check.mjs');
  put('wt/.git', 'gitdir: elsewhere'); put('wt/src/big.js');
  put('tool/node_modules/pkg/index.js');
  mkdirSync(path.join(out, 'deep', 'clone', '.git'), { recursive: true }); put('deep/clone/readme.md');
  symlinkSync(base, path.join(out, 'link'), 'junction');
  const stage = path.join(base, 'stage');
  // Windows PowerShell, the shell a runner answers ssh with.
  const powershell = path.join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  const said = async (dir) => (await run({ executable: powershell, args: ['-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(outStageScript(dir, stage), 'utf16le').toString('base64')], timeoutMs: 60_000 })).stdout.text.split(/\r?\n/).filter(Boolean);
  const lines = await said(out);
  assert.deepEqual(lines.filter((l) => l.startsWith('SKIP ')).sort(), ['SKIP deep/clone', 'SKIP link', 'SKIP tool/node_modules', 'SKIP wt']);
  assert.equal(lines.at(-1), 'STAGED');
  const staged = readdirSync(path.join(stage, 'out'), { recursive: true, withFileTypes: true }).filter((e) => e.isFile()).map((e) => path.relative(path.join(stage, 'out'), path.join(e.parentPath ?? e.path, e.name)).replaceAll('\\', '/')).sort();
  assert.deepEqual(staged, ['result.md', 'run/log.txt', 'tool/check.mjs']);
  assert.deepEqual(await said(path.join(out, 'run')), ['CLEAN']);
  assert.deepEqual(await said(path.join(base, 'missing')), ['NONE']);
});

test('results: every copy of a fetch shares one time box, and a work/out copy that runs out of it is left on the runner with its command', async (t) => {
  const dest = mkdtempSync(path.join(os.tmpdir(), 'agenv-fetch-test-'));
  t.after(() => rmSync(dest, { recursive: true, force: true }));
  const copies = [];
  const io = {
    ps: async (tools, host, script) => ({ ok: true, err: '', out: script.includes('robocopy') ? 'SKIP wt\r\nSTAGED\r\n' : script.includes("'STATUS.md','out'") ? 'out\r\n' : script.includes('rev-parse') ? 'e'.repeat(40) + '\r\n' : '' }),
    scp: async (tools, args, timeoutMs) => { copies.push({ from: args[0], timeoutMs }); return args[0].includes('/fetch-stage/') ? { ok: false, timedOut: true, err: '' } : { ok: true, err: '' }; },
  };
  const r = await fetchSession({ root: 'C:/runner' }, {}, { id: 'RUNNER-A', host: 'runner-a.example' }, 'unit-1', dest, [], io);
  assert.ok(copies.length >= 2 && copies.every((c) => c.timeoutMs > 0 && c.timeoutMs <= FETCH_MS), JSON.stringify(copies));
  assert.ok(copies.some((c) => c.from === 'runner-a.example:C:/runner/fetch-stage/unit-1/out'), 'the staged copy is what comes home');
  assert.ok(r.lines.includes('work/out left on the runner: wt (a nested work tree, node_modules or a link)'), r.lines.join('\n'));
  assert.ok(r.lines.some((l) => l.startsWith('work/out not copied within ' + FETCH_MS / 60000 + ' min; copy it by hand: scp -r runner-a.example:C:/runner/sessions/unit-1/work/out ')), r.lines.join('\n'));
  assert.equal(r.tip, 'e'.repeat(40));
});
