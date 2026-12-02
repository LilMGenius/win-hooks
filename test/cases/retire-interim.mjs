// Plan task 46: lab/retire-interim.mjs archives the interim repository Q only on a recorded green
// verdict, a matching parity digest, a live id equal to the recorded Q id and an explicit
// --archive naming that id. failure runs the four refusal branches against fixtures, with a gh
// shim that records every call: a missing verdict exits 3, a red verdict, a parity digest mismatch
// and a foreign repository id each exit 4, the shim saw no archive call, and the real Q still
// reads isArchived false (read-only gh repo view; notRun where gh cannot see Q, as on CI runners).
// happy archives Q for real and is one-way: it runs only with --param confirm=<the recorded Q id>
// and the founder session's green verdict at --param verdict=<file>; without both it does nothing.
import { createHash } from "node:crypto"
import { existsSync, readFileSync, writeFileSync } from "node:fs"
import path from "node:path"
import { ROOT } from "../helpers/harness.mjs"

export const name = "retire-interim"
export const tier = "F"

const SCRIPT = path.join(ROOT, "lab", "retire-interim.mjs")
const SHIM = path.join(ROOT, "lab", "fixtures", "gh-shim.mjs")
const FIXTURE_Q = "example-owner/interim-profile"
const FIXTURE_Q_ID = "R_fixtureQ0001"
const FIXTURE_P_ID = "R_fixtureP0001"
const TASK43 = path.join(ROOT, ".omo", "evidence", "agenv-execution", "task-43", "happy.json")
const json = (t) => { try { return JSON.parse(t) } catch { return null } }

// One refusal branch: lays the verdict and ledger, runs the script with the shim, reads the log.
async function branch(ctx, label, { verdict, ledgerBytes = "{\"rows\":[]}\n", digest, liveId = FIXTURE_Q_ID }) {
  const dir = ctx.tmp(label)
  const ledger = path.join(dir, "parity.json")
  writeFileSync(ledger, ledgerBytes)
  const verdictPath = path.join(dir, "migration-verdict.json")
  if (verdict) writeFileSync(verdictPath, JSON.stringify({ verdict, recordedAt: "2026-11-04T00:00:00Z", session: "fixture-session", parityReceipt: "parity.json", parityDigest: digest ?? createHash("sha256").update(ledgerBytes).digest("hex") }))
  // A task-43 receipt shaped like the real one: repo.id names the product repository, qRepo.id
  // names Q; the script must take qRepo.id.
  const receipt = path.join(dir, "task-43-happy.json")
  writeFileSync(receipt, JSON.stringify({ task: 43, repo: { id: FIXTURE_P_ID, name: "LilMGenius/show-me-the-env" }, qRepo: { id: FIXTURE_Q_ID, name: FIXTURE_Q, visibility: "PRIVATE" } }))
  const log = path.join(dir, "gh.log")
  writeFileSync(log, "")
  const r = await ctx.run(process.execPath, [SCRIPT, "--verdict", verdictPath, "--q-receipt", receipt, "--repo", FIXTURE_Q, "--archive", FIXTURE_Q_ID, "--outcome", path.join(dir, "outcome.json"), "--gh-shim", SHIM], { env: ctx.env({ GH_SHIM_LOG: log, GH_SHIM_ID: liveId }), expectExit: "any" })
  const calls = readFileSync(log, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l))
  return { exit: r.record.exit, out: json(r.stdout.toString().trim()), calls }
}

// The real Q, read-only through the operator's own gh sign-in: isArchived must still be false.
async function qStillLive(ctx, id) {
  const Q = ctx.params.interim
  if (!Q) return ctx.notRun(id, "no interim repository passed (--param interim=<owner/repo>)")
  const r = await ctx.run("gh", ["repo", "view", Q, "--json", "isArchived"], { expectExit: "any", inheritHome: true })
  const v = json(r.stdout.toString())
  if (r.record.exit !== 0 || typeof v?.isArchived !== "boolean") return ctx.notRun(id, "gh cannot read " + Q + " here (exit " + r.record.exit + ")")
  ctx.check(id, v.isArchived === false, v)
}

export async function failure(ctx) {
  const variants = [
    ["missing-verdict", { verdict: null }, 3, "no-verdict"],
    ["red-verdict", { verdict: "red" }, 4, "red-verdict"],
    ["digest-mismatch", { verdict: "green", digest: "0".repeat(64) }, 4, "parity-digest-mismatch"],
    ["foreign-id", { verdict: "green", liveId: "R_someOtherRepo" }, 4, "foreign-id"],
    // The product repository's id is in the receipt too; a live id equal to it is still foreign.
    ["product-id", { verdict: "green", liveId: FIXTURE_P_ID }, 4, "foreign-id"],
  ]
  ctx.expectFail(variants.map(([label]) => label + "-proceeds"))
  for (const [label, setup, exit, reason] of variants) {
    const b = await branch(ctx, label, setup)
    // The defect each fixture plants is a reason to stop; this check fails exactly when the script stopped for it.
    ctx.check(label + "-proceeds", !(b.exit === exit && b.out?.reason === reason), { exit: b.exit, reason: b.out?.reason, branch: b.out?.branch, detail: b.out?.detail })
    ctx.check(label + "-no-archive-call", b.out?.archiveCalled === false && !b.calls.some((c) => c.includes("archive")), { calls: b.calls })
    await qStillLive(ctx, label + "-q-not-archived")
  }
}

export async function happy(ctx) {
  const verdict = ctx.params.verdict && path.resolve(ctx.params.verdict)
  const confirm = ctx.params.confirm
  const receipt = path.resolve(ctx.params.receipt ?? TASK43)
  const v = verdict && existsSync(verdict) ? json(readFileSync(verdict, "utf8")) : null
  const Q = ctx.params.interim
  if (!Q || !confirm || v?.verdict !== "green" || !existsSync(receipt)) return ctx.inconclusive("archiving is one-way; pass --param interim=<owner/repo> --param verdict=<green migration-verdict.json> --param confirm=<the Q id the task-43 receipt records> [--param receipt=<task-43 happy.json>] from the founder's session")
  const outcome = path.join(path.dirname(verdict), "outcome.json")
  const r = await ctx.run(process.execPath, [SCRIPT, "--verdict", verdict, "--q-receipt", receipt, "--repo", Q, "--archive", confirm, "--outcome", outcome], { expectExit: 0, inheritHome: true })
  const o = json(r.stdout.toString().trim())
  ctx.check("archived-with-explicit-repository", o?.branch === "archived" && o?.detail?.command?.includes(Q), o)
  const after = await ctx.run("gh", ["repo", "view", Q, "--json", "isArchived,visibility,pushedAt"], { inheritHome: true })
  ctx.check("q-archived-visibility-unchanged", json(after.stdout.toString())?.isArchived === true, json(after.stdout.toString()))
}
