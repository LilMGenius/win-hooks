#!/usr/bin/env node
// Reads every Claude account the proxy (CLIProxyAPI) serves once a pass: weekly share left, Fable share left and reset tickets.
// It writes one log line and raises the alerts a person needs to add an account or press a reset before the accounts run dry,
// and it never turns an account off or on or stops any work. The hidden agenv-quota-guard task (the product manifest's
// tasks.quotaGuard) runs one pass every 15 minutes from an installed copy, with the quota launcher cli-proxy-api-quota.cmd copied
// beside it; that launcher only reads (it asks the usage endpoint with each auth file's token and never prints one). state.json in
// --dir keeps the readings, and agenv run reads it as models.shareFile (docs/QUEUE.md).
//   node quota-guard.mjs [--dir <folder>] [--alerts <file>] [--auth-dir <folder>] [--table <file>] [--no-toast] [--now <ISO time>]
//   --dir       the folder of state.json and quota-guard.log; default the folder this copy is in
//   --alerts    the file each alert line is appended to; default alerts.md in --dir
//   --auth-dir  the proxy's auth files, read to tell which accounts serve Fable; default ~/.cli-proxy-api
//   --table     a saved quota table read instead of asking the accounts (a replay or a test)
//   --no-toast  write the alerts without a desktop notification
//   --now       the time of the pass (a replay or a test)
// Exits 0 after a pass, 1 when the reading fails, 2 on a usage error.
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';

export const LIMITS = {
  // An account under this share gets one warning with its time to 0: at the fastest fall measured on 2026-12-02 (7 points in 30
  // minutes) 10 points last about 40 minutes, time enough to press a reset.
  low: 10,
  // Every account together under this gets one warning to add an account or press a reset: about 85 minutes at that same fall.
  sum: 20,
  // A share at or over this after being under it means a reset ticket or the weekly reset was used, since a weekly share rises only
  // at a reset.
  ticket: 90,
  // A Fable share under this on an account that serves Fable gets one warning; kept from the guard's first version (2026-11-30) and
  // judged again against measured Fable use.
  fable: 20,
  // Readings kept for the 30-minute use: eight passes 15 minutes apart, two hours.
  history: 8,
};

// One row per account the quota table prints: { cpa, weekly, fable, error, ticketsLeft }; weekly is null when the usage endpoint
// answered with an error instead of a share.
export function parseTable(text) {
  const rows = {};
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    const m = /^(\S+@\S+)\s+(on|off)\s+(?:(\d+)%|(HTTP \d+|error))/.exec(line);
    if (!m) continue;
    const fable = /Fable (\d+)%/.exec(line);
    const tickets = /\s(\d+)\/(\d+)(\s|$)/.exec(line.slice(m[0].length));
    rows[m[1]] = { cpa: m[2], weekly: m[3] === undefined ? null : Number(m[3]), fable: fable ? Number(fable[1]) : null, error: m[4] ?? null, ticketsLeft: tickets ? Number(tickets[1]) : null };
  }
  return rows;
}

const stamp = (now) => now.toLocaleString('sv-SE');
const short = (email) => email.split('@')[0];

// One pass over a reading: { alerts, line, state }. state is { fired, last, hist }: fired holds each alert raised and not yet cleared,
// so an alert is raised once each time its value crosses the mark; last is each account's last share; hist the recent readings.
export function pass({ rows, state: before = {}, now, servesFable = () => false, limits = LIMITS }) {
  const state = { fired: { ...(before.fired ?? {}) }, last: { ...(before.last ?? {}) }, hist: [...(before.hist ?? [])] };
  const alerts = [];
  const fire = (key, level, text) => { if (!state.fired[key]) { state.fired[key] = stamp(now); alerts.push(level + ' ' + text); } };
  const clear = (key) => { delete state.fired[key]; };

  // Each account: its share, or its last share marked ~ when the endpoint answered with an error.
  let sum = 0, known = 0;
  const parts = [];
  for (const [email, r] of Object.entries(rows)) {
    const prev = state.last[email] ?? null;
    let w = r.weekly, mark = '';
    if (w === null) {
      if (typeof prev?.weekly === 'number') { w = prev.weekly; mark = '~'; }
    } else {
      if (typeof prev?.weekly === 'number' && prev.weekly < limits.ticket && w >= limits.ticket) {
        alerts.push('INFO ' + email + ' weekly jumped ' + prev.weekly + '% -> ' + w + '%: a reset ticket or the weekly reset was used');
        clear('low-' + email);
      }
      if (w < limits.low) {
        let eta = 'no earlier fall to measure';
        if (prev?.at && prev.weekly > w) {
          const perMin = (prev.weekly - w) / Math.max(1, (now - Date.parse(prev.at)) / 60000);
          eta = 'about ' + Math.round(w / perMin) + ' min to 0 at ' + (perMin * 60).toFixed(1) + ' points an hour';
        }
        fire('low-' + email, 'WARN', email + ' weekly ' + w + '% < ' + limits.low + ': ' + eta + '; nothing stops; add an account or press a reset');
      } else clear('low-' + email);
      state.last[email] = { weekly: w, at: now.toISOString() };
    }
    if (w !== null) { sum += w; known++; }
    parts.push(short(email) + ' ' + (w === null ? '?' : mark + w));
  }
  const all = known > 0 && known === Object.keys(rows).length;
  if (all && sum < limits.sum) fire('sum', 'WARN', 'SUM the ' + known + ' accounts together ' + sum + '% < ' + limits.sum + ' (' + parts.join(', ') + '): add an account or press a reset');
  else if (all) clear('sum');

  for (const [email, r] of Object.entries(rows)) {
    if (r.fable === null) continue;
    if (r.fable < limits.fable && r.weekly > 0 && servesFable(email)) fire('fable-' + email, 'WARN', email + ' Fable ' + r.fable + '% passed below ' + limits.fable + ' while the proxy serves Fable sessions from it');
    else if (r.fable >= limits.fable) clear('fable-' + email);
  }

  // The pool is every account the proxy serves with share left. Its use is each account's fall since the reading about 30 minutes
  // back (the oldest kept when none is that old), scaled to 30 minutes; when the pool is short of that use, one RESET NOW line names
  // the account to reset: of the accounts with a reset ticket left, the one with the least share.
  state.hist = [...state.hist, { at: now.toISOString(), w: Object.fromEntries(Object.entries(rows).filter(([, r]) => typeof r.weekly === 'number').map(([e, r]) => [e, r.weekly])) }].slice(-limits.history);
  const pool = Object.entries(rows).filter(([, r]) => r.cpa === 'on' && typeof r.weekly === 'number' && r.weekly > 0);
  const poolLeft = pool.reduce((s, [, r]) => s + r.weekly, 0);
  const back = [...state.hist].reverse().find((h) => now - Date.parse(h.at) >= 25 * 60000) ?? state.hist[0];
  let use30 = null;
  if (back !== state.hist.at(-1)) {
    const mins = (now - Date.parse(back.at)) / 60000;
    let fall = 0;
    for (const [e, r] of Object.entries(rows)) if (typeof r.weekly === 'number' && typeof back.w[e] === 'number' && back.w[e] > r.weekly) fall += back.w[e] - r.weekly;
    if (mins >= 10) use30 = fall * 30 / mins;
  }
  if (use30 !== null && use30 > 0 && poolLeft < use30) {
    const withTicket = Object.entries(rows).filter(([, r]) => (r.ticketsLeft ?? 0) > 0 && typeof r.weekly === 'number').sort((a, b) => a[1].weekly - b[1].weekly);
    const pick = withTicket.length ? withTicket[0][0] + ' (weekly ' + withTicket[0][1].weekly + '%, ' + withTicket[0][1].ticketsLeft + ' tickets left)' : 'none has a ticket left: add an account';
    fire('reset-pool', 'WARN', 'RESET NOW pool ' + poolLeft + '% left < ' + use30.toFixed(1) + '% used in 30 minutes at ' + stamp(now).slice(11, 16) + ' (' + pool.map(([e, r]) => short(e) + ' ' + r.weekly).join(', ') + '): reset ' + pick);
  } else if (use30 !== null && poolLeft >= use30 * 2) clear('reset-pool');

  // Which accounts carried the load since the reading before.
  const prevHist = state.hist.length > 1 ? state.hist.at(-2) : null;
  const load = prevHist ? Object.entries(rows).filter(([e, r]) => typeof r.weekly === 'number' && typeof prevHist.w[e] === 'number' && prevHist.w[e] !== r.weekly).map(([e, r]) => short(e) + ' ' + (r.weekly > prevHist.w[e] ? '+' : '') + (r.weekly - prevHist.w[e])).join(', ') : '';
  const cells = Object.entries(rows).map(([e, r]) => short(e) + '@ ' + (r.error ?? r.weekly + '%') + (r.fable === null ? '' : ' F' + r.fable) + ' ' + r.cpa).join(' | ');
  const sumText = all ? String(sum) : known ? sum + '+?' : '?';
  const line = stamp(now) + ' ' + cells + ' | sum ' + sumText + ' | pool ' + poolLeft + (use30 === null ? '' : ' | 30-min use ' + use30.toFixed(1)) + (load ? ' | load ' + load : '') + ' | alerts ' + alerts.length;
  return { alerts, line, state };
}

// Whether the proxy serves Fable from an account: its auth file is enabled and excludes no Fable model.
function servesFable(authDir, email) {
  let name;
  try { name = fs.readdirSync(authDir).find((f) => f.endsWith('-' + email + '.json')); } catch { return false; }
  if (!name) return false;
  const auth = JSON.parse(fs.readFileSync(path.join(authDir, name), 'utf8'));
  return !auth.disabled && !(auth.excluded_models ?? []).some((m) => /^claude-fable-/.test(m));
}

// The table the quota launcher prints, run from the launcher's own bytes after its #PS marker the way the launcher runs itself.
function readTable(launcher) {
  if (!fs.existsSync(launcher)) throw new Error('no quota launcher at ' + launcher + '; scripts/repair-quota-guard-task.ps1 installs it beside this script');
  const command = "$s = [IO.File]::ReadAllText('" + launcher.replace(/'/g, "''") + "'); Invoke-Expression $s.Substring($s.LastIndexOf('#' + 'PS') + 3)";
  const args = ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', command];
  let r = spawnSync('pwsh', args, { encoding: 'utf8', windowsHide: true, timeout: 120000 });
  if (r.error?.code === 'ENOENT') r = spawnSync('powershell', args, { encoding: 'utf8', windowsHide: true, timeout: 120000 });
  if (r.error) throw new Error('the quota launcher did not run: ' + r.error.message);
  return (r.stdout ?? '') + (r.stderr ? '\n[stderr]\n' + r.stderr : '');
}

function toast(title, body) {
  if (process.platform !== 'win32') return 'skipped: not Windows';
  const esc = (s) => s.replace(/[<>&'"]/g, (c) => ({ '<': '&lt;', '>': '&gt;', '&': '&amp;', "'": '&apos;', '"': '&quot;' })[c]);
  const script = [
    '[Windows.UI.Notifications.ToastNotificationManager, Windows.UI.Notifications, ContentType = WindowsRuntime] > $null',
    '[Windows.Data.Xml.Dom.XmlDocument, Windows.Data.Xml.Dom.XmlDocument, ContentType = WindowsRuntime] > $null',
    '$x = New-Object Windows.Data.Xml.Dom.XmlDocument',
    "$x.LoadXml('<toast><visual><binding template=\"ToastGeneric\"><text>" + esc(title).replace(/'/g, "''") + '</text><text>' + esc(body).replace(/'/g, "''") + "</text></binding></visual></toast>')",
    "[Windows.UI.Notifications.ToastNotificationManager]::CreateToastNotifier('{1AC14E77-02E7-4E5D-B744-2EB1AE5198B7}\\WindowsPowerShell\\v1.0\\powershell.exe').Show([Windows.UI.Notifications.ToastNotification]::new($x))",
  ].join('; ');
  const r = spawnSync('powershell', ['-NoProfile', '-Command', script], { encoding: 'utf8', windowsHide: true, timeout: 30000 });
  return r.status === 0 ? 'shown' : 'failed: ' + (r.stderr ?? '').trim().slice(0, 120);
}

const USAGE = 'usage: node quota-guard.mjs [--dir <folder>] [--alerts <file>] [--auth-dir <folder>] [--table <file>] [--no-toast] [--now <ISO time>]';

function main() {
  let values;
  try {
    ({ values } = parseArgs({ options: { dir: { type: 'string' }, alerts: { type: 'string' }, 'auth-dir': { type: 'string' }, table: { type: 'string' }, 'no-toast': { type: 'boolean' }, now: { type: 'string' } } }));
  } catch (e) { console.error(e.message + '\n' + USAGE); return 2; }
  const here = path.dirname(fileURLToPath(import.meta.url));
  const dir = path.resolve(values.dir ?? here);
  const alertFile = path.resolve(values.alerts ?? path.join(dir, 'alerts.md'));
  const authDir = (values['auth-dir'] ?? '~/.cli-proxy-api').replace(/^~(?=$|[\\/])/, os.homedir());
  const now = values.now ? new Date(values.now) : new Date();
  if (Number.isNaN(now.getTime())) { console.error('--now takes an ISO time\n' + USAGE); return 2; }
  let table;
  try { table = values.table ? fs.readFileSync(values.table, 'utf8') : readTable(path.join(here, 'cli-proxy-api-quota.cmd')); }
  catch (e) { console.error(e.message); return 1; }
  fs.mkdirSync(dir, { recursive: true });
  const statePath = path.join(dir, 'state.json');
  const before = fs.existsSync(statePath) ? JSON.parse(fs.readFileSync(statePath, 'utf8')) : {};
  const out = pass({ rows: parseTable(table), state: before, now, servesFable: (email) => servesFable(authDir, email) });
  const log = path.join(dir, 'quota-guard.log');
  fs.appendFileSync(log, out.line + '\n');
  if (out.alerts.length) fs.mkdirSync(path.dirname(alertFile), { recursive: true });
  for (const alert of out.alerts) {
    fs.appendFileSync(alertFile, '- ' + stamp(now) + ' ' + (values.table ? '[replay] ' : '') + alert + '\n');
    const shown = values['no-toast'] ? 'skipped' : toast('Claude quota ' + alert.split(' ')[0], alert.slice(alert.indexOf(' ') + 1));
    fs.appendFileSync(log, stamp(now) + ' toast ' + shown + '\n');
  }
  // agenv run reads this file between passes, so it is replaced whole.
  fs.writeFileSync(statePath + '.tmp', JSON.stringify(out.state, null, 1));
  fs.renameSync(statePath + '.tmp', statePath);
  console.log(out.line);
  return 0;
}

if (process.argv[1] && fs.realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) process.exitCode = main();
