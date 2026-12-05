// Observe the same task definition Task Scheduler will register, without comparing XML formatting
// or relying on localized schtasks error output. Any read failure other than not-found is fatal.
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { probe } from '../runtime.mjs';
import { runArgv } from '../lifecycle.mjs';
import { isOwnHome } from './own-user.mjs';
import { commands } from './startup.mjs';

export const CURRENT_USER = 'CURRENT_USER_SID';
const utf16 = (text) => Buffer.from(text, 'utf16le').toString('base64');
const readTask = (name, xml) => `
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)
$sid = [Security.Principal.WindowsIdentity]::GetCurrent().User.Value
function As-Sid($user) {
    if (-not $user -or $user -match '^S-1-') { return $user }
    try { return ([Security.Principal.NTAccount]::new($user)).Translate([Security.Principal.SecurityIdentifier]).Value }
    catch { return $user }
}
$service = New-Object -ComObject 'Schedule.Service'
$service.Connect()
$out = @{ sid = $sid; xml = $null; owned = $false; matches = $false }
try { $task = $service.GetFolder('\\').GetTask('${name}') }
catch { if ($_.Exception.GetBaseException().HResult -ne -2147024894) { throw }; $task = $null }
if ($task) {
    $out.xml = $task.Xml
    $want = $service.NewTask(0)
    $want.XmlText = [Text.Encoding]::Unicode.GetString([Convert]::FromBase64String('${utf16(xml)}')).Replace('${CURRENT_USER}', $sid)
    $got = $task.Definition
    $out.owned = (As-Sid $got.Principal.UserId) -eq $sid -and $got.RegistrationInfo.Description -eq $want.RegistrationInfo.Description
    if ($out.owned -and $got.Triggers.Count -eq 1 -and $got.Actions.Count -eq 1) {
        $trigger = $got.Triggers.Item(1)
        $action = $got.Actions.Item(1)
        $wt = $want.Triggers.Item(1)
        $wa = $want.Actions.Item(1)
        $out.matches = $task.Enabled -and $trigger.Type -eq $wt.Type -and $trigger.Enabled -and
            (As-Sid $trigger.UserId) -eq $sid -and $trigger.Delay -eq $wt.Delay -and
            -not $trigger.StartBoundary -and -not $trigger.EndBoundary -and -not $trigger.Repetition.Interval -and
            $action.Type -eq $wa.Type -and -not $action.WorkingDirectory -and
            [Environment]::ExpandEnvironmentVariables($action.Path) -ieq [Environment]::ExpandEnvironmentVariables($wa.Path) -and
            [Environment]::ExpandEnvironmentVariables($action.Arguments) -ceq [Environment]::ExpandEnvironmentVariables($wa.Arguments) -and
            $got.Principal.LogonType -eq $want.Principal.LogonType -and $got.Principal.RunLevel -eq $want.Principal.RunLevel -and
            -not $got.Settings.RunOnlyIfIdle -and -not $got.Settings.RunOnlyIfNetworkAvailable
        foreach ($key in @('Hidden', 'MultipleInstances', 'ExecutionTimeLimit', 'DisallowStartIfOnBatteries', 'StopIfGoingOnBatteries', 'RestartCount', 'RestartInterval')) {
            if ($got.Settings.$key -ne $want.Settings.$key) { $out.matches = $false }
        }
    }
}
$out | ConvertTo-Json -Compress
`;

export function windowsLogon(ctx) {
  return {
    async read(name, xml) {
      commands('win32', { name }); // Enforce the owned-name grammar before embedding it in PowerShell.
      const ps = path.win32.join(ctx.env.SystemRoot ?? 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
      const r = await probe(ctx.env, (env) => runArgv([ps, '-NoProfile', '-NonInteractive', '-EncodedCommand', utf16(readTask(name, xml))], { ...ctx, env }, { timeoutMs: 45_000 }));
      if (r.status !== 'satisfied') throw new Error('cannot read scheduled task ' + name + ': ' + (r.timedOut ? 'timed out' : r.stderr.text.trim() || r.status));
      return JSON.parse(r.stdout.text);
    },
    async register(name, bytes) {
      if (!isOwnHome(ctx.home)) throw new Error('refusing to register a user task for another home');
      // Only the import file is temporary. The task resolves an installed application at logon.
      const dir = mkdtempSync(path.join(os.tmpdir(), 'agenv-logon-'));
      try {
        const file = path.join(dir, name + '.xml');
        const { register } = commands('win32', { name, file });
        writeFileSync(file, bytes);
        const r = await runArgv(register, ctx, { timeoutMs: 20_000 });
        if (r.status !== 'satisfied') throw new Error('cannot register ' + name + ': ' + (r.stderr.text.trim() || r.status));
      } finally { rmSync(dir, { recursive: true, force: true }); }
    },
  };
}
