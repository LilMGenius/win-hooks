import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { copyFileSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';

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
