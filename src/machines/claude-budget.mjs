// Spend weekly percentage points, not account counts or API dollars. The quarter-hour quota guard records each
// reachable account's opening balance for the 24-hour day ending at (or a whole number of days before) its reset.
import fs from 'node:fs';

const minute = 60_000, day = 1440 * minute;
const points = (n) => Number.isFinite(n) && n >= 0 && n <= 100;
const no = (why) => ({ ok: false, available: 0, why });
const json = (file) => JSON.parse(fs.readFileSync(file, 'utf8'));

// An empty *weekly* pool restricts automatic handoffs. A missing observation grants no Claude, but does not mean GPT itself is down.
export function poolDepleted(file, now = Date.now()) {
  if (!file) return false;
  try {
    const sample = json(file).hist.at(-1), at = Date.parse(sample.at);
    return now >= at && now - at <= 30 * minute && Number.isFinite(sample.drainedUntil) && sample.drainedUntil > now;
  } catch { return false; }
}

// Quote without writing, or reserve immediately before dispatch. Every picker for the pool must name the same local ledger.
// A reservation is an operator's estimated upper bound for a whole unit. Pacing is admission control, not a per-token cutoff.
export function claudeAdmission({ shareFile, ledgerFile, launchPoints, model = 'opus', minutes, reserve = false, now = Date.now() }) {
  if (!shareFile || !ledgerFile || !(Number.isFinite(launchPoints) && launchPoints > 0) || !(Number.isFinite(minutes) && minutes > 0)) return no('Claude pacing needs a quota guard reading, a dispatch ledger, session minutes and positive claudeLaunchPoints');
  const lock = ledgerFile + '.lock';
  let locked = false;
  try {
    // Exclusive mkdir serializes even two watcher processes on the leader. A crashed holder's lock fails closed.
    if (reserve) { fs.mkdirSync(lock); locked = true; }
    const { last, hist } = json(shareFile);
    const sample = hist.at(-1)?.at, sampledAt = Date.parse(sample);
    if (!Number.isFinite(sampledAt) || sampledAt > now || now - sampledAt > 30 * minute) return no('Claude quota guard reading missing or older than two passes');
    let available = 0;
    for (const { at, weekly, pace } of Object.values(last)) {
      if (!pace || !points(weekly) || !points(pace.opening)) continue;
      if (!(Number.isInteger(pace.days) && pace.days >= 1 && pace.days <= 7 && Number.isFinite(pace.reset) && pace.until === pace.reset - (pace.days - 1) * day && sampledAt >= pace.until - day && now < pace.until)) continue;
      const used = Math.max(0, pace.opening - weekly);
      const cap = /fable/i.test(model) ? (points(pace.fable) ? pace.fable : 0) : weekly;
      // CPA chooses the seat. Clipping each seat at zero would forgive an overdraft whenever CPA
      // concentrates a day's work on one seat; the other seats would still admit their entire allowance.
      const reachable = at === sample && pace.ready === true;
      available += Math.min(reachable ? cap : 0, weekly, pace.opening / pace.days - used);
    }
    let receipts;
    try { receipts = json(ledgerFile); } catch (e) { if (e.code !== 'ENOENT') throw e; receipts = []; }
    if (!Array.isArray(receipts) || !receipts.every((r) => Number.isFinite(r?.points) && r.points > 0 && Number.isFinite(r.until))) return no('Claude dispatch ledger is invalid');
    // Never credit a receipt merely because time passed. Wait for the guard to have observed usage *after* the
    // session deadline. Actual burn and in-flight estimates can briefly overlap; err toward holding a unit.
    const pending = receipts.filter((r) => sampledAt <= r.until);
    available = Math.max(0, available - pending.reduce((sum, r) => sum + r.points, 0));
    const ok = launchPoints <= available;
    if (reserve && ok) {
      pending.push({ points: launchPoints, until: now + minutes * minute });
      fs.writeFileSync(ledgerFile + '.tmp', JSON.stringify(pending));
      fs.renameSync(ledgerFile + '.tmp', ledgerFile);
    }
    return { ok, available, why: `Claude daily allowance ${available.toFixed(2)} weekly points available; ${launchPoints} requested` };
  } catch (e) {
    return no('Claude pacing could not read or reserve the shared budget (' + (e.code ?? e.name) + ')');
  } finally {
    if (locked) fs.rmdirSync(lock);
  }
}
