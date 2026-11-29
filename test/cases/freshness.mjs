// Plan task 5: the ontology's claims registry records how old each factual verification is without
// copying the facts. happy runs the knowledge-status tool on the registry as committed (one record per
// claim, every owner anchor resolving, unknown dates kept null), then on a fixture at a fixed clock:
// omitted intervals take the 7/30/90-day defaults by kind, a verification older than its interval is
// flagged overdue, and the source event date stays apart from the verification date. failure plants
// a duplicate id and a malformed date; the tool must refuse each and name the offending id. Every run
// leaves the checkout's HEAD, porcelain and staged diff as they were. Needs --param ontology=<path>.
import path from "node:path"
import { registryOf, claim, ontology, snapshot, status } from "../helpers/knowledge.mjs"

export const name = "freshness"
export const tier = "F"

export async function happy(ctx) {
  const o = ontology(ctx)
  if (!o) return
  const before = await snapshot(ctx, o.root)
  const reg = await status(ctx, o, path.join(o.root, ...registryOf(ctx)), { now: null })
  ctx.check("one-record-per-registered-claim", reg.exit === 0 && reg.rows?.length === o.claims.length && o.claims.every((c) => reg.rows.some((r) => r.id === c.id)), { exit: reg.exit, records: reg.rows?.length, registered: o.claims.length, stderr: reg.stderr.slice(0, 300) })
  ctx.check("unknown-dates-stay-null", Boolean(reg.rows) && reg.rows.every((r) => (o.claims.find((c) => c.id === r.id).lastVerifiedAt === null) === (r.lastVerifiedAt === null && r.status === "unverified")), reg.rows?.map((r) => ({ id: r.id, lastVerifiedAt: r.lastVerifiedAt, status: r.status })))
  const verified = "2025-11-01T00:00:00Z"
  const fx = await status(ctx, o, [
    { ...claim(o, "release-default", verified), kind: "release", reviewIntervalDays: undefined },
    { ...claim(o, "status-default", verified), reviewIntervalDays: undefined },
    { ...claim(o, "strategy-default", verified), kind: "strategy", reviewIntervalDays: undefined },
    claim(o, "stale", "2025-10-01T00:00:00Z", { sourceEventAt: "2025-09-15T00:00:00Z" }),
    claim(o, "fresh", "2025-12-20T00:00:00Z"),
  ])
  const by = Object.fromEntries((fx.rows ?? []).map((r) => [r.id, r]))
  const days = (id) => by[id] && (Date.parse(by[id].dueAt) - Date.parse(verified)) / 86400000
  ctx.check("defaults-7-30-90-by-kind", fx.exit === 0 && by["release-default"]?.reviewIntervalDays === 7 && days("release-default") === 7 && days("status-default") === 30 && days("strategy-default") === 90, { exit: fx.exit, stderr: fx.stderr.slice(0, 300), intervals: ["release-default", "status-default", "strategy-default"].map((id) => by[id]?.reviewIntervalDays) })
  ctx.check("stale-verification-flagged", by.stale?.status === "overdue" && by.fresh?.status === "current", { stale: by.stale?.status, fresh: by.fresh?.status })
  ctx.check("source-event-separate-from-verification", by.stale?.sourceEventAt === "2025-09-15T00:00:00Z" && by.stale?.lastVerifiedAt === "2025-10-01T00:00:00Z", { sourceEventAt: by.stale?.sourceEventAt, lastVerifiedAt: by.stale?.lastVerifiedAt })
  const after = await snapshot(ctx, o.root)
  ctx.check("checkout-unchanged", JSON.stringify(before) === JSON.stringify(after), { head: after.head, stagedBytes: after.staged.length })
}

export async function failure(ctx) {
  const o = ontology(ctx)
  if (!o) return
  ctx.expectFail(["duplicate-id-accepted", "malformed-date-accepted"])
  const before = await snapshot(ctx, o.root)
  const dup = await status(ctx, o, [claim(o, "twice", null), claim(o, "twice", null)])
  ctx.check("duplicate-id-accepted", !(dup.exit !== 0 && /twice/.test(dup.stderr)), { exit: dup.exit, stderr: dup.stderr })
  const bad = await status(ctx, o, [claim(o, "bad-date", "2026-02-30T00:00:00Z")])
  ctx.check("malformed-date-accepted", !(bad.exit !== 0 && /bad-date/.test(bad.stderr)), { exit: bad.exit, stderr: bad.stderr })
  const after = await snapshot(ctx, o.root)
  ctx.check("checkout-unchanged", JSON.stringify(before) === JSON.stringify(after), { head: after.head })
}

