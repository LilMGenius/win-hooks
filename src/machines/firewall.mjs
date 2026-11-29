// The temporary Windows Firewall rule that lets another computer on the local network reach the setup server's port, and its removal.
// Every rule is named agenv- plus letters, digits and hyphens, so everything this product opened can be found and removed by that
// prefix, and the name is checked before it goes into a script. Opening needs an elevated shell; the caller says so when it is refused.
import { run } from '../runtime.mjs';
import { parseCidr } from './subnet.mjs';
import { powershellCommand } from './transport.mjs';

const NAME = /^agenv-[A-Za-z0-9-]{1,48}$/;
export const serveRuleName = (port) => 'agenv-serve-' + port;

function checked(name) {
  if (!NAME.test(name)) throw new Error('A firewall rule is named with the agenv- prefix, then letters, digits and hyphens: ' + name);
  return name;
}

async function powershell(script) {
  const r = await run({ ...(await powershellCommand({ host: 'local', script })), timeoutMs: 60_000 });
  return { ok: r.exit === 0 && !r.error, out: r.stdout.text, why: (r.stderr.text.trim().split(/\r?\n/)[0] || r.error || 'exit ' + r.exit).slice(0, 200) };
}

// remote is a network written as a.b.c.d/n; program is the executable the rule applies to (the one that listens).
export async function openServePort({ port, remote, program = process.execPath }) {
  const name = checked(serveRuleName(port));
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('A firewall rule needs a port from 1 to 65535, got ' + port);
  if (!parseCidr(remote)) throw new Error('A firewall rule needs a network written as a.b.c.d/n, got ' + remote);
  if (!/^[^'"\r\n]+$/.test(program)) throw new Error('The program path cannot be put into a firewall rule: ' + program);
  const done = await powershell([
    "$ErrorActionPreference = 'Stop'",
    "Remove-NetFirewallRule -Name '" + name + "' -ErrorAction SilentlyContinue",
    "New-NetFirewallRule -Name '" + name + "' -DisplayName 'agenv setup server (local network, temporary)' -Direction Inbound -Protocol TCP -LocalPort " + port + " -Action Allow -RemoteAddress '" + remote + "' -Program '" + program + "' | Out-Null",
    "'rule added'",
  ].join('\n'));
  if (!done.ok || !done.out.includes('rule added')) throw new Error(done.why);
  return { name };
}

export async function serveRuleExists(name) {
  checked(name);
  const done = await powershell("if (Get-NetFirewallRule -Name '" + name + "' -ErrorAction SilentlyContinue) { 'exists' } else { 'absent' }");
  if (!done.ok) throw new Error(done.why);
  return done.out.includes('exists');
}

export async function closeServePort(name) {
  checked(name);
  const done = await powershell("Remove-NetFirewallRule -Name '" + name + "' -ErrorAction SilentlyContinue; 'removed'");
  if (!done.ok) throw new Error(done.why);
}
