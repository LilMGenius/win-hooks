// The quota guard turns a reading of the proxy's Claude accounts into one log line, the alerts a person acts on, and the state
// agenv run reads as its share file. Every account and time here is invented.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { LIMITS, parseTable, pass } from '../scripts/quota-guard.mjs';
import { shareLeft } from '../src/machines/model-pick.mjs';

const SCRIPT = path.resolve(import.meta.dirname, '../scripts/quota-guard.mjs');
const HEAD = ['Account              CPA Weekly left Model left Blocked Resets      Tickets Usable ticket', '-------              --- ----------- ---------- ------- ------      ------- -------------'];
const row = (email, weekly, fable, tickets = '0/2', blocked = '') => email.padEnd(21) + 'on  ' + (String(weekly) + (/^\d+$/.test(String(weekly)) ? '%' : '')).padEnd(12) + ('Fable ' + fable + '%').padEnd(11) + (blocked + ' ').padEnd(8) + '12-03 13:00 ' + tickets;
const table = (...rows) => [...HEAD, ...rows].join('\n');
const at = (minutes) => new Date(Date.UTC(2026, 0, 1, 0, minutes));

test('a reading gives each account its proxy switch, weekly and Fable share, tickets and hold, and an account the endpoint refused has no share', () => {
  const rows = parseTable(table(row('a@example.com', 12, 48, '3/4'), row('b@example.com', 'HTTP 429', 0), row('c@example.com', 100, 100, '0/2', 'organization_on_hold')));
  assert.deepEqual(rows['a@example.com'], { cpa: 'on', weekly: 12, fable: 48, error: null, ticketsLeft: 3, hold: false });
  assert.deepEqual([rows['b@example.com'].weekly, rows['b@example.com'].error], [null, 'HTTP 429']);
  assert.deepEqual([rows['c@example.com'].weekly, rows['c@example.com'].hold], [100, true]);
});

test('an account under the low mark is warned once with its time to 0, and again only after it rose above the mark', () => {
  const reading = (a) => parseTable(table(row('a@example.com', a, 50), row('b@example.com', 80, 50)));
  const first = pass({ rows: reading(17), now: at(0) });
  const low = pass({ rows: reading(7), state: first.state, now: at(30) });
  assert.deepEqual(low.alerts, ['WARN a@example.com weekly 7% < ' + LIMITS.low + ': about 21 min to 0 at 20.0 points an hour; nothing stops; add an account or press a reset']);
  const still = pass({ rows: reading(6), state: low.state, now: at(45) });
  assert.deepEqual(still.alerts, []);
  const reset = pass({ rows: reading(100), state: still.state, now: at(60) });
  assert.deepEqual(reset.alerts, ['INFO a@example.com weekly jumped 6% -> 100%: a reset ticket or the weekly reset was used']);
  const again = pass({ rows: reading(9), state: reset.state, now: at(75) });
  assert.equal(again.alerts.length, 1);
  assert.match(again.alerts[0], /^WARN a@example\.com weekly 9%/);
});

test('every account together under the sum mark warns once, and an account the endpoint refused counts at its last share', () => {
  const first = pass({ rows: parseTable(table(row('a@example.com', 30, 50), row('b@example.com', 40, 50))), now: at(0) });
  const low = pass({ rows: parseTable(table(row('a@example.com', 12, 50), row('b@example.com', 'HTTP 429', 50))), state: first.state, now: at(15) });
  assert.ok(low.alerts.some((a) => a.startsWith('WARN SUM the 2 accounts together 52%')) === false, 'the refused account counts at 40, so the sum is 52');
  const lower = pass({ rows: parseTable(table(row('a@example.com', 11, 50), row('b@example.com', 8, 50))), state: low.state, now: at(30) });
  assert.ok(lower.alerts.some((a) => a.startsWith('WARN SUM the 2 accounts together 19% < ' + LIMITS.sum)), lower.alerts.join('\n'));
  assert.match(low.line, /b@example\.com HTTP 429 F50 on \| sum 52 \|/);
});

test('a pool short of its 30-minute use names the account to reset: the one with a ticket left and the least share', () => {
  let state;
  for (const [minutes, a, b] of [[0, 40, 50], [15, 30, 40], [30, 20, 30]]) {
    const r = pass({ rows: parseTable(table(row('a@example.com', a, 50, '0/2'), row('b@example.com', b, 50, '2/4'))), state, now: at(minutes) });
    assert.ok(!r.alerts.some((x) => x.includes('RESET NOW')), 'a pool of 50 against a use of 40 calls no reset yet');
    state = r.state;
  }
  const short = pass({ rows: parseTable(table(row('a@example.com', 1, 50, '0/2'), row('b@example.com', 4, 50, '2/4'))), state, now: at(45) });
  const call = short.alerts.find((a) => a.startsWith('WARN RESET NOW'));
  assert.ok(call, short.alerts.join('\n'));
  assert.match(call, /pool 5% left < 65\.0% used in 30 minutes/);
  assert.match(call, /reset b@example\.com \(weekly 4%, 2 tickets left\)$/);
  assert.match(short.line, /load a@example\.com -19, b@example\.com -26/);
});

test('a Fable share under its floor warns only for an account the proxy serves Fable from', () => {
  const rows = parseTable(table(row('a@example.com', 50, 10), row('b@example.com', 50, 10)));
  const r = pass({ rows, now: at(0), servesFable: (email) => email === 'a@example.com' });
  assert.deepEqual(r.alerts, ['WARN a@example.com Fable 10% passed below ' + LIMITS.fable + ' while the proxy serves Fable sessions from it']);
});

test('two accounts that share a local part keep their own shares in the log line, which the COGGS builder watch reads by address', () => {
  const r = pass({ rows: parseTable(table(row('b@example.com', 0, 0), row('b@example.org', 31, 71))), now: at(0) });
  assert.match(r.line, / b@example\.com 0% F0 on \| b@example\.org 31% F71 on \| sum 31 \| pool 31 \|/);
});

test('a hold takes the account under every other priority once, and a share read without the hold puts its own priority back', () => {
  const reading = (blocked) => parseTable(table(row('a@example.com', 100, 50, '0/2', blocked), row('b@example.com', 40, 50), row('c@example.com', 30, 50)));
  const priorities = { 'a@example.com': 100, 'b@example.com': null, 'c@example.com': 50 };
  const held = pass({ rows: reading('organization_on_hold'), now: at(0), priorities });
  assert.deepEqual(held.moves, [{ email: 'a@example.com', priority: -1 }]);
  assert.deepEqual(held.alerts, ['HOLD a@example.com answered organization_on_hold: taking it out of the proxy rotation (priority 100 -> -1); its login and auth file stay as they are']);
  assert.match(held.line, /a@example\.com 100% F50 on held \| b@example\.com 40% F50 on \| c@example\.com 30% F50 on \| sum 70 \| pool 70 \|/);
  const moved = { ...priorities, 'a@example.com': -1 };
  const still = pass({ rows: reading('organization_on_hold'), state: held.state, now: at(15), priorities: moved });
  assert.deepEqual([still.moves, still.alerts], [[], []]);
  const back = pass({ rows: reading(''), state: still.state, now: at(30), priorities: moved });
  assert.deepEqual(back.moves, [{ email: 'a@example.com', priority: 100 }]);
  assert.deepEqual(back.alerts, ['INFO a@example.com reads a share without the hold again: back in the proxy rotation at priority 100']);
  assert.deepEqual(back.state.held, {});
});

test('the state keeps two hours of readings, and agenv run reads the last one as the share left', (t) => {
  let state;
  for (let i = 0; i < 12; i++) state = pass({ rows: parseTable(table(row('a@example.com', 60 - i, 50), row('b@example.com', 30, 50))), state, now: at(i * 15) }).state;
  assert.equal(state.hist.length, LIMITS.history);
  const dir = mkdtempSync(path.join(os.tmpdir(), 'agenv-quota-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  writeFileSync(path.join(dir, 'state.json'), JSON.stringify(state));
  assert.equal(shareLeft(path.join(dir, 'state.json')), 49 + 30);
});

test('one pass from a saved table writes the log line, each alert and the state, with no notification', (t) => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'agenv-quota-cli-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  writeFileSync(path.join(dir, 'reading.txt'), table(row('a@example.com', 5, 50), row('b@example.com', 60, 50)));
  const r = spawnSync(process.execPath, [SCRIPT, '--table', path.join(dir, 'reading.txt'), '--dir', path.join(dir, 'guard'), '--auth-dir', path.join(dir, 'none'), '--no-toast', '--now', '2026-01-01T00:00:00Z'], { encoding: 'utf8', windowsHide: true });
  assert.equal(r.status, 0, r.stderr);
  assert.match(readFileSync(path.join(dir, 'guard', 'quota-guard.log'), 'utf8'), /a@example\.com 5% F50 on \| b@example\.com 60% F50 on \| sum 65 \| pool 65 \| alerts 1\n/);
  assert.match(readFileSync(path.join(dir, 'guard', 'alerts.md'), 'utf8'), /^- \S+ \S+ \[replay\] WARN a@example\.com weekly 5%/);
  assert.deepEqual(Object.keys(JSON.parse(readFileSync(path.join(dir, 'guard', 'state.json'), 'utf8'))).sort(), ['fired', 'held', 'hist', 'last']);
  assert.equal(spawnSync(process.execPath, [SCRIPT, '--bogus'], { encoding: 'utf8' }).status, 2);
});

test('one pass moves a held account through its auth file priority alone and leaves an account --keep names byte for byte', (t) => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'agenv-quota-hold-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const auth = path.join(dir, 'auth');
  mkdirSync(auth);
  const held = { type: 'claude', email: 'a@example.com', access_token: 'token-a', refresh_token: 'refresh-a', disabled: false, priority: 100 };
  const kept = JSON.stringify({ type: 'claude', email: 'keep@example.com', access_token: 'token-k', refresh_token: 'refresh-k', disabled: false });
  writeFileSync(path.join(auth, 'claude-1-a@example.com.json'), JSON.stringify(held));
  writeFileSync(path.join(auth, 'claude-2-keep@example.com.json'), kept);
  writeFileSync(path.join(dir, 'reading.txt'), table(row('a@example.com', 100, 50, '0/2', 'organization_on_hold'), row('keep@example.com', 60, 50, '0/2', 'organization_on_hold')));
  const r = spawnSync(process.execPath, [SCRIPT, '--table', path.join(dir, 'reading.txt'), '--dir', path.join(dir, 'guard'), '--auth-dir', auth, '--keep', 'keep@example.com', '--no-toast', '--now', '2026-01-01T00:00:00Z'], { encoding: 'utf8', windowsHide: true });
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(JSON.parse(readFileSync(path.join(auth, 'claude-1-a@example.com.json'), 'utf8')), { ...held, priority: -1 });
  assert.equal(readFileSync(path.join(auth, 'claude-2-keep@example.com.json'), 'utf8'), kept);
  assert.match(readFileSync(path.join(dir, 'guard', 'alerts.md'), 'utf8'), /\[replay\] HOLD keep@example\.com answered organization_on_hold; --keep names it, so it stays in the proxy rotation and only this alert is raised\n/);
});
