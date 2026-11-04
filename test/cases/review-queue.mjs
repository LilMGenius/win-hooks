// Plan task 6: the ontology's knowledge-status tool turns the claims registry into a review queue in
// one fixed order (invalid, unverified, overdue by due date, then current, ties by id). happy runs the
// tool's own tests, then a fixture at a fixed clock that holds one claim of every state in shuffled
// order: the queue must come out in exactly that order, a stale claim flagged overdue, and two runs
// byte-identical. failure plants an owner anchor that does not exist (an unowned item), a duplicate
// id and a malformed date; the tool must refuse each and name the offending record. Every run leaves
// the checkout's HEAD, porcelain and staged diff as they were. Needs --param ontology=<path>.
import path from "node:path"
import { claim, ontology, snapshot, status } from "../helpers/knowledge.mjs"

export const name = "review-queue"
export const tier = "F"

export async function happy(ctx) {
  const o = ontology(ctx)
  if (!o) return
  const before = await snapshot(ctx, o.root)
  const t = await ctx.run(process.execPath, ["--test", path.join(o.root, "tools", "knowledge-status.test.mjs")], { cwd: o.root, expectExit: "any" })
  ctx.check("tool-tests-pass", t.record.exit === 0, { exit: t.record.exit, tail: t.stdout.toString().split(/\r?\n/).filter((l) => /^# (pass|fail)/.test(l)) })
  const fixture = [
    claim(o, "current-b", "2025-12-20T00:00:00Z"),
    claim(o, "overdue-late", "2025-11-20T00:00:00Z"),
    claim(o, "unverified-b", null),
    claim(o, "future", "2027-01-01T00:00:00Z"),
    claim(o, "overdue-early", "2025-10-01T00:00:00Z"),
    claim(o, "unverified-a", null),
    claim(o, "current-a", "2025-12-20T00:00:00Z"),
  ]
  const one = await status(ctx, o, fixture)
  const two = await status(ctx, o, fixture)
  const order = one.rows?.map((r) => r.id + ":" + r.status)
  ctx.check("queue-ordered", JSON.stringify(order) === JSON.stringify(["future:invalid", "unverified-a:unverified", "unverified-b:unverified", "overdue-early:overdue", "overdue-late:overdue", "current-a:current", "current-b:current"]), { exit: one.exit, order, stderr: one.stderr.slice(0, 300) })
  ctx.check("stale-items-flagged", one.rows?.filter((r) => r.status === "overdue").map((r) => r.id).join() === "overdue-early,overdue-late", null)
  ctx.check("queue-deterministic", one.exit === 0 && one.stdout === two.stdout && one.stdout.length > 0, { bytes: one.stdout.length })
  const after = await snapshot(ctx, o.root)
  ctx.check("checkout-unchanged", JSON.stringify(before) === JSON.stringify(after), { head: after.head, stagedBytes: after.staged.length })
}

export async function failure(ctx) {
  const o = ontology(ctx)
  if (!o) return
  ctx.expectFail(["broken-anchor-accepted", "duplicate-id-accepted", "malformed-date-accepted"])
  const before = await snapshot(ctx, o.root)
  const owner = o.owner.split("#")[0] + "#no-such-heading-planted"
  const cases = [
    ["broken-anchor-accepted", [claim(o, "unowned", null, { owner })], /unowned/],
    ["duplicate-id-accepted", [claim(o, "twice", null), claim(o, "twice", null)], /twice/],
    ["malformed-date-accepted", [claim(o, "bad-date", "2026-13-01T00:00:00Z")], /bad-date/],
  ]
  for (const [id, claims, named] of cases) {
    const r = await status(ctx, o, claims)
    ctx.check(id, !(r.exit !== 0 && named.test(r.stderr)), { exit: r.exit, stderr: r.stderr })
  }
  const after = await snapshot(ctx, o.root)
  ctx.check("checkout-unchanged", JSON.stringify(before) === JSON.stringify(after), { head: after.head })
}

