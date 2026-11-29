// Takes the temporary setup server away and reads back that it is gone: the process that serves, the port that answered and the
// firewall rule that let the network in. It only ends a process that still answers on the recorded port, because a process number
// can be reused by something else after the server ended on its own.
import { existsSync, readFileSync, rmSync } from 'node:fs';
import net from 'node:net';
import { closeServePort, serveRuleExists } from './firewall.mjs';

const answers = (host, port, ms = 1500) => new Promise((resolve) => {
  const s = net.connect({ host, port });
  const done = (value) => { s.destroy(); resolve(value); };
  s.setTimeout(ms, () => done(false));
  s.on('connect', () => done(true));
  s.on('error', () => done(false));
});

function alive(pid) {
  try { process.kill(pid, 0); return true; } catch (e) { return e.code === 'EPERM'; }
}

const wait = async (check, ms = 6000) => {
  const end = Date.now() + ms;
  while (Date.now() < end) { if (await check()) return true; await new Promise((r) => setTimeout(r, 100)); }
  return check();
};

// Returns { ok, lines }. ok is false only when something that should be gone still is.
export async function detach({ stateFile }) {
  if (!existsSync(stateFile)) return { ok: true, lines: ['Nothing to remove: no setup server is recorded as running.'] };
  let record;
  try { record = JSON.parse(readFileSync(stateFile, 'utf8')); } catch { record = null; }
  const lines = [];
  let ok = true;
  if (!record?.pid || !record.port) {
    rmSync(stateFile, { force: true });
    return { ok: true, lines: ['The record of the setup server could not be read, so it was removed. Nothing else was touched.'] };
  }
  const host = record.host ?? '127.0.0.1';
  const running = alive(record.pid);
  if (running && (await answers(host, record.port))) {
    process.kill(record.pid);
    const stopped = await wait(async () => !alive(record.pid) && !(await answers(host, record.port)));
    if (stopped) lines.push('The setup server on port ' + record.port + ' is closed: process ' + record.pid + ' was stopped and nothing answers there any more.');
    else { ok = false; lines.push('Process ' + record.pid + ' was told to stop but port ' + record.port + ' still answers. Stop it by hand, then run this again.'); }
  } else if (running) {
    lines.push('Process ' + record.pid + ' is running but nothing answers on port ' + record.port + ', so it is not the setup server any more; it was left alone and the old record is removed.');
  } else {
    lines.push('The setup server recorded here (process ' + record.pid + ') was not running, so nothing was stopped; its record is removed.');
  }
  if (record.firewallRule) {
    try {
      await closeServePort(record.firewallRule);
      if (await serveRuleExists(record.firewallRule)) { ok = false; lines.push('The firewall rule ' + record.firewallRule + ' is still there after removing it; remove it from an elevated shell.'); }
      else lines.push('The firewall rule ' + record.firewallRule + ' was removed and reading it back finds none.');
    } catch (e) { ok = false; lines.push('The firewall rule ' + record.firewallRule + ' could not be removed (' + e.message + '); remove it from an elevated shell.'); }
  }
  if (ok) rmSync(stateFile, { force: true });
  return { ok, lines };
}
