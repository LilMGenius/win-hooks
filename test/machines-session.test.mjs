import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { doneScript, gatherInputs, launchFile, loadScript, parseDone, parseLoad, publicRemote, secretFiles, startScript, statusScript } from '../src/machines/session.mjs';
import { findGit, gitIn } from '../src/git.mjs';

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
});

test('inputs: inputs/<file> comes from the unit\'s repository, an untracked path is copied, a tracked one is left to the checkout, and media and scratch stay here', async (t) => {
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
  assert.equal(existsSync(path.join(dir, 'docs', 'tracked.md')), false);
  assert.equal(readFileSync(path.join(dir, 'records', 'run', 'result.json'), 'utf8'), '{}\n');
  for (const left of ['clip.mp4', 'cache.local', 'frames']) assert.equal(existsSync(path.join(dir, 'records', 'run', left)), false, left);
  assert.deepEqual([got.shared, got.skipped], [[], 4]);
  assert.match(readFileSync(path.join(dir, 'SKIPPED.txt'), 'utf8'), /records\/missing\.json \(not found\)/);
});
