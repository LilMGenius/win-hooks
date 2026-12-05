import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { parseTable, pass } from '../scripts/quota-guard.mjs';
import { claudeAdmission, poolDepleted } from '../src/machines/claude-budget.mjs';

const day = 86_400_000, minute = 60_000;
const start = Date.parse('2030-12-31T15:00:00Z');
const iso = (ms) => new Date(ms).toISOString();
function fixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'budget-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const shareFile = path.join(dir, 'guard.json'), ledgerFile = path.join(dir, 'dispatch.json');
  let state;
  return {
    shareFile, ledgerFile,
    read(at, table) {
      state = pass({ rows: parseTable(table), state, now: new Date(at), servesFable: (name) => name.startsWith('a@') }).state;
      fs.writeFileSync(shareFile, JSON.stringify(state));
    },
    check(options) { return claudeAdmission({ shareFile, ledgerFile, now: start, launchPoints: 10, minutes: 45, ...options }); },
  };
}
const row = (account, weekly, reset, { cpa = 'on', fable = 100, blocked = '' } = {}) =>
  `${account}@example.com ${cpa} ${weekly}% Fable ${fable}% ${blocked} ${iso(reset)} 0/2`;

test('a confirmed empty pool differs from a spent daily allowance, incomplete reading, or an expired reset', t => {
  const f = fixture(t), reset = start + minute;
  f.read(start, row('a', 0, reset));
  assert.equal(poolDepleted(f.shareFile, start), true);
  assert.equal(poolDepleted(f.shareFile, reset), false);
  f.read(start, row('a', 0, reset) + '\nb@example.com on HTTP 429');
  assert.equal(poolDepleted(f.shareFile, start), false);
  f.read(start, row('a', 1, reset));
  assert.equal(poolDepleted(f.shareFile, start), false);
});

test('individual reset days split remaining share; held, off and inaccessible Fable shares buy no launch', (t) => {
  const f = fixture(t);
  const table = (a) => [row('a', a, start + 7 * day, { fable: 3 }), row('b', 45, start + 3 * day),
    row('c', 100, start + day, { cpa: 'off' }), row('d', 100, start + day, { blocked: 'organization_on_hold' })].join('\n');
  f.read(start, table(100));
  assert.ok(Math.abs(f.check().available - (100 / 7 + 45 / 3)) < 0.0001);
  assert.equal(f.check({ model: 'claude-fable-9' }).available, 3);
  assert.equal(f.check({ model: 'claude-fable-9' }).ok, false);
  f.read(start + minute, table(90));
  assert.ok(Math.abs(f.check({ now: start + minute }).available - (100 / 7 - 10 + 45 / 3)) < 0.0001);
  assert.equal(fs.existsSync(f.ledgerFile), false, 'a quote writes no ledger');
});

test('a proxy drawing past one seat’s quota consumes the pool allowance, not just that seat’s slice', t => {
  const f = fixture(t), reset = start + 7 * day;
  const table = n => [row('a', 100, reset), row('b', n, reset)].join('\n');
  f.read(start, table(100));
  f.read(start + minute, table(75)); // 25 points already spent out of the pool’s 28.57 today, all on b.
  for (const model of ['opus', 'claude-fable-9']) {
    const quote = f.check({ now: start + minute, model });
    assert.ok(Math.abs(quote.available - (200 / 7 - 25)) < 0.0001);
    assert.equal(quote.ok, false);
  }
});

test('staggered launches cannot reuse the same share; no release until the timeout and a newer reading', (t) => {
  const f = fixture(t);
  const table = row('a', 100, start + 7 * day);
  f.read(start, table);
  assert.equal(f.check({ reserve: true }).ok, true);
  assert.equal(f.check({ reserve: true }).ok, false, 'a second runner against the same ledger');
  f.read(start + 40 * minute, table);
  assert.equal(f.check({ now: start + 50 * minute }).ok, false, 'last sample preceded session deadline');
  f.read(start + 60 * minute, table);
  assert.equal(f.check({ now: start + 60 * minute }).ok, true);
  fs.mkdirSync(f.ledgerFile + '.lock');
  assert.equal(f.check({ reserve: true, now: start + 60 * minute }).ok, false, 'another watcher owns the ledger transaction');
});

test('a new reset-relative day apportions its opening balance; crossing the boundary needs a new observation', (t) => {
  const f = fixture(t), reset = start + 7 * day;
  f.read(start, row('a', 100, reset));
  f.read(start + day - minute, row('a', 65, reset));
  assert.equal(f.check({ now: start + day }).ok, false);
  f.read(start + day, row('a', 65, reset));
  assert.ok(Math.abs(f.check({ now: start + day }).available - 65 / 6) < 0.0001);
  f.read(reset - minute, row('a', 16, reset));
  assert.equal(f.check({ now: reset - minute }).available, 16);
  assert.equal(f.check({ now: reset }).ok, false, 'no credit inferred at expiry');
  f.read(reset, row('a', 100, reset + 7 * day));
  assert.ok(Math.abs(f.check({ now: reset }).available - 100 / 7) < 0.0001);
});

test('missing, stale, future, malformed and legacy telemetry and an unknown reservation estimate fail closed', (t) => {
  const f = fixture(t);
  assert.equal(f.check().ok, false);
  f.read(start, row('a', 100, start + day));
  assert.equal(f.check({ now: start + 31 * minute }).ok, false);
  assert.equal(f.check({ now: start - minute }).ok, false);
  assert.equal(f.check({ launchPoints: null }).ok, false);
  f.read(start + minute, 'a@example.com on HTTP 429 Fable 50%');
  assert.equal(f.check({ now: start + minute }).ok, false);
  f.read(start + minute, 'a@example.com on 80% Fable 50% 12-01 12:00 0/2');
  assert.equal(f.check({ now: start + minute }).ok, false);
  f.read(start + minute, row('a', 80, start + 8 * day));
  assert.equal(f.check({ now: start + minute }).ok, false);
  f.read(start, row('a', 100, start + day));
  fs.writeFileSync(f.ledgerFile, '{');
  assert.equal(f.check({ reserve: true }).ok, false, 'never discard an unreadable ledger');
});
