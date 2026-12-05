// The host keeps resolved hook paths in memory, not necessarily in open file
// handles. A session process older than the observed removal may still use
// them. Return its host's oldest process start, or -Infinity if we cannot tell.

import { spawnSync } from 'node:child_process';
import { join } from 'node:path';

const HOST_PROCESS = {
  claude: { exe: /^claude.*\.exe$/i, package: /[\\/]@anthropic-ai[\\/]claude-code[\\/]/i },
  codex: { exe: /^codex.*\.exe$/i, package: /[\\/]@openai[\\/]codex[\\/]/i },
};

export function oldestHostProcess(host) {
  const powershell = join(process.env.SystemRoot || 'C:/Windows', 'System32/WindowsPowerShell/v1.0/powershell.exe');
  const script = '$ErrorActionPreference = "Stop"; '
    + 'Get-CimInstance Win32_Process -Filter "Name LIKE \'claude%.exe\' OR Name LIKE \'codex%.exe\' OR Name = \'node.exe\'" '
    + '| ForEach-Object { [pscustomobject]@{ name = $_.Name; command = $_.CommandLine; '
    + 'born = if ($_.CreationDate) { $_.CreationDate.ToUniversalTime().ToString("o") } } } '
    + '| ConvertTo-Json -Compress';
  const r = spawnSync(powershell, ['-NoProfile', '-NonInteractive', '-Command', script], {
    encoding: 'utf8', windowsHide: true, timeout: 5000,
  });
  if (r.status !== 0) return -Infinity;
  try {
    const rows = r.stdout.trim() ? [JSON.parse(r.stdout)].flat() : [];
    const { exe, package: npm } = HOST_PROCESS[host.id];
    const candidates = rows.filter(({ name, command }) => exe.test(name)
      || (/^node\.exe$/i.test(name) && (!command || npm.test(command))));
    return Math.min(...candidates.map(({ born }) => Date.parse(born) || -Infinity));
  } catch {
    return -Infinity;
  }
}
