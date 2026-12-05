import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { listAdapter, planLists } from '../src/lists.mjs';

const skillTasks = ['skill-links', 'runner-skills'];

test('task repairs refuse a foreign home before any OS or filesystem write', { skip: process.platform !== 'win32' }, (t) => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'agenv-task-guard-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const common = `
function Get-ProductManifest { [pscustomobject]@{ tasks = [pscustomobject]@{ cliProxyApi = [pscustomobject]@{ launcherSource='launcher'; launcher='runner'; taskName='agenv-test'; taskPath='\\' }; omoShims = [pscustomobject]@{ runner='runner'; log='log'; taskName='agenv-test'; taskPath='\\' }; skillLinks = [pscustomobject]@{ runner='runner'; log='log'; taskName='agenv-test'; taskPath='\\' }; runnerSkills = [pscustomobject]@{ runner='runner'; log='log'; taskName='agenv-test'; taskPath='\\'; minute=5 }; quotaGuard = [pscustomobject]@{ runner='runner'; dir='dir'; log='log'; taskName='agenv-test'; taskPath='\\'; minutes=15 } } } }
function Get-ProfileManifest { [pscustomobject]@{ skillLinks = [pscustomobject]@{ sources = @() } } }
function Get-ApplicationRoot { $PSScriptRoot }
function Get-CliProxyHome($manifest) { 'install' }
function Expand-Token($value, $manifest) { Join-Path $PSScriptRoot $value }
function Test-UserEnvWrite($value) { return $false }
function Get-ScheduledTask { return $null }
function Test-Path { return $true }
function New-Item { throw 'WRITE WAS REACHED' }
function Register-ScheduledTask { throw 'REGISTRATION WAS REACHED' }
function Set-ScheduledTask { throw 'REGISTRATION WAS REACHED' }
function Unregister-ScheduledTask { throw 'REMOVAL WAS REACHED' }
`;
  writeFileSync(path.join(dir, 'common.ps1'), common);
  const failures = [];
  for (const name of ['repair-service.ps1', 'repair-omo-shim-task.ps1', 'repair-skill-links-task.ps1', 'repair-runner-skills-task.ps1', 'repair-quota-guard-task.ps1']) {
    copyFileSync(path.resolve(import.meta.dirname, '../scripts', name), path.join(dir, name));
    const result = spawnSync('pwsh', ['-NoProfile', '-NonInteractive', '-File', path.join(dir, name)], { encoding: 'utf8', windowsHide: true });
    if (result.status === 0 || !/refusing to register a user task/.test(result.stderr)) failures.push(name + ': ' + result.stderr);
  }
  assert.deepEqual(failures, []);
});

test('fresh Windows launch refuses a foreign home before creating a probe task', { skip: process.platform !== 'win32' }, (t) => {
  const parent = mkdtempSync(path.join(os.tmpdir(), 'agenv-foreign-'));
  t.after(() => rmSync(parent, { recursive: true, force: true }));
  const foreign = path.join(parent, 'foreign-home');
  const script = path.resolve(import.meta.dirname, '../src/platform/windows-path.ps1').replaceAll("'", "''");
  const command = `function global:New-Item { throw 'WRITE WAS REACHED' }; & '${script}' -Mode launch -Command node`;
  const result = spawnSync('pwsh', ['-NoProfile', '-NonInteractive', '-Command', command], { env: { ...process.env, USERPROFILE: foreign }, encoding: 'utf8', windowsHide: true });
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /refusing to register a user task/);
});

// Run the actual load list and repair scripts, substituting only the scheduler and the installed paths.
test('Windows load refreshes both skill task actions when the profile drops a source', { skip: process.platform !== 'win32' }, async (t) => {
  const root = mkdtempSync(path.join(os.tmpdir(), 'agenv-task-refresh-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const scripts = path.join(root, 'scripts');
  const dataRoot = path.join(root, 'test profile');
  const retained = path.join(root, 'kept checkout');
  const dropped = path.join(root, 'retired checkout');
  for (const dir of [scripts, dataRoot, retained, dropped]) mkdirSync(dir);
  const product = JSON.parse(readFileSync(path.resolve(import.meta.dirname, '../manifest.json'), 'utf8'));
  for (const key of ['skillLinks', 'runnerSkills']) {
    for (const field of ['runner', 'log']) product.tasks[key][field] = path.join(root, 'installed', path.basename(product.tasks[key][field]));
  }
  writeFileSync(path.join(root, 'manifest.json'), JSON.stringify(product));
  for (const name of skillTasks) copyFileSync(path.resolve(import.meta.dirname, `../scripts/repair-${name}-task.ps1`), path.join(scripts, `repair-${name}-task.ps1`));
  copyFileSync(path.resolve(import.meta.dirname, '../scripts/common.ps1'), path.join(scripts, 'product-common.ps1'));
  writeFileSync(path.join(scripts, 'link-skills.mjs'), "console.log('0 repairs');\n");
  writeFileSync(path.join(scripts, 'runner-skills.mjs'), "throw new Error('scheduled actions must not run in this test');\n");
  writeFileSync(path.join(scripts, 'common.ps1'), `
. (Join-Path $PSScriptRoot 'product-common.ps1')
function Test-UserEnvWrite($value) { return $true }
function Get-ScheduledTask($TaskName, $TaskPath) {
    $file = Join-Path $script:ApplicationRoot ($TaskName + '.json')
    if (Test-Path -LiteralPath $file) { Get-Content -Raw -LiteralPath $file | ConvertFrom-Json }
}
function New-ScheduledTaskPrincipal($UserId, $LogonType, $RunLevel) { @{ UserId = $UserId } }
function New-ScheduledTaskTrigger {
    param([switch]$AtLogOn, [string]$User, [switch]$Once, [datetime]$At, [timespan]$RepetitionInterval)
    if ($AtLogOn) { return @{ CimClass = @{ CimClassName = 'MSFT_TaskLogonTrigger' } } }
    return @{ CimClass = @{ CimClassName = 'MSFT_TaskTimeTrigger' }; StartBoundary = $At.ToString('s'); Repetition = @{ Interval = 'PT1H' } }
}
function New-ScheduledTaskSettingsSet { @{ Hidden = $true } }
function New-ScheduledTaskAction($Execute, $Argument) { @{ Execute = $Execute; Arguments = $Argument } }
function Register-ScheduledTask {
    param($TaskName, $TaskPath, $Action, $Principal, $Trigger, $Settings, [switch]$Force)
    @{ Actions = @($Action); Triggers = @($Trigger); Settings = $Settings } | ConvertTo-Json -Depth 6 | Set-Content -LiteralPath (Join-Path $script:ApplicationRoot ($TaskName + '.json'))
    Add-Content -LiteralPath (Join-Path $script:ApplicationRoot 'registrations.log') -Value $TaskName
}
function Unregister-ScheduledTask {
    param($TaskName, $TaskPath, [switch]$Confirm)
    Remove-Item -LiteralPath (Join-Path $script:ApplicationRoot ($TaskName + '.json'))
}
`);
  const ctx = { home: os.userInfo().homedir, platform: 'win32', applicationRoot: root, dataRoot };
  const profile = { skillLinks: { sources: [retained, dropped], runners: { hosts: ['runner-a'], root: 'C:/runner', exclude: [], plugins: ['tool/helper'] } } };
  const taskFiles = [product.tasks.skillLinks, product.tasks.runnerSkills].map(({ taskName }) => path.join(root, taskName + '.json'));
  const registrations = () => readFileSync(path.join(root, 'registrations.log'), 'utf8').trim().split(/\r?\n/);
  const command = (file) => {
    const args = JSON.parse(readFileSync(file, 'utf8')).Actions[0].Arguments;
    return Buffer.from(args.match(/-EncodedCommand (\S+)$/)[1], 'base64').toString('utf16le');
  };
  const actions = () => taskFiles.map(command);
  const plan = async () => {
    writeFileSync(path.join(dataRoot, 'manifest.json'), JSON.stringify(profile));
    return (await planLists({ profile, ctx })).desired;
  };
  const apply = async (desired) => {
    assert.deepEqual(desired.map((a) => a.inputs.list), ['skillLinks.tasks'], 'task drift is planned even when each checkout link already passes');
    const [action] = desired;
    const result = await listAdapter({ profile, ctx }).apply({ ...action, resourceKeys: action.writes });
    assert.equal(result.status, 'changed', result.summary);
  };

  const initial = await plan();
  assert.equal(taskFiles.some(existsSync), false, 'preview does not create tasks');
  await apply(initial);
  for (const args of actions()) assert.ok(args.includes(dropped));
  assert.equal(registrations().length, 2);

  profile.skillLinks.sources = [retained];
  const refresh = await plan();
  assert.notEqual(refresh[0].inputs.settings, initial[0].inputs.settings, 'approval names the selected profile settings');
  for (const args of actions()) assert.ok(args.includes(dropped), 'preview leaves the stale actions untouched');
  await apply(refresh);
  for (const args of actions()) {
    assert.ok(args.includes(retained));
    assert.ok(!args.includes(dropped));
  }
  assert.ok(actions()[1].includes('tool/helper'));
  assert.equal(registrations().length, 4, 'each task is registered again once');
  assert.deepEqual(await plan(), [], 'a matching action and runner need no second repair');
  assert.equal(registrations().length, 4);

  profile.skillLinks.sources = [];
  await apply(await plan());
  assert.equal(existsSync(taskFiles[0]), false, 'no local source leaves no local task');
  assert.match(command(taskFiles[1]), /--plugin 'tool\/helper' --no-sources/);
  assert.equal(registrations().length, 5, 'only the plugin-only runner task is registered again');

  delete profile.skillLinks.runners;
  await apply(await plan());
  assert.equal(taskFiles.some(existsSync), false, 'no sources or runners leaves no obsolete task actions');
  assert.deepEqual(await plan(), []);
});
