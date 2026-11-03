// Task 4's own case: the runner, driven as a CLI, reports pass only for an honest run. The failure
// variant plants a nonzero exit, a killed process, a wrong output digest, a case that ran nothing,
// a thrown assertion, an empty registry and a receipt it cannot replace; for each the check that
// the runner accepted it must fail.
import { mkdirSync, readFileSync } from "node:fs"
import path from "node:path"
import { ROOT } from "../helpers/harness.mjs"
import { writeCases } from "../helpers/fixtures.mjs"

export const name = "qa-runner"
export const tier = "F"
const QA = path.join(ROOT, "scripts", "qa.mjs")

async function runner(ctx, casesDir, caseName, evidence) {
  const r = await ctx.run(process.execPath, [QA, "--cases-dir", casesDir, "--case", caseName, "--variant", "happy", "--evidence-dir", evidence], { timeoutMs: 60_000, expectExit: "any" })
  let receipt = null
  try { receipt = JSON.parse(readFileSync(path.join(evidence, "happy.json"), "utf8")) } catch {}
  return { exit: r.record.exit, receipt }
}

export async function happy(ctx) {
  const cases = writeCases(ctx.tmp("cases"), ["good"])
  const evidence = ctx.tmp("evidence")
  const first = await runner(ctx, cases, "good", evidence)
  const second = await runner(ctx, cases, "good", evidence)
  const cmd = first.receipt?.commands?.[0]
  ctx.check("honest-run-accepted", first.exit === 0 && first.receipt?.status === "pass" && first.receipt?.ok === true, { exit: first.exit, status: first.receipt?.status })
  ctx.check("receipt-observed", cmd?.exit === 0 && cmd?.stdout?.bytes === 2 && typeof cmd?.start === "string" && typeof cmd?.end === "string" && first.receipt?.tier === "F" && first.receipt?.simulated === true, cmd ?? null)
  ctx.check("receipt-replaced", Boolean(second.receipt?.runId) && second.receipt.runId !== first.receipt?.runId, null)
}

export async function failure(ctx) {
  const plants = ["nonzero", "killed", "digest", "empty", "throws"]
  const cases = writeCases(ctx.tmp("cases"), [...plants, "good"])
  for (const p of plants) {
    const r = await runner(ctx, cases, p, ctx.tmp("evidence"))
    ctx.check(p + "-accepted", r.exit === 0 || r.receipt?.status === "pass", { exit: r.exit, status: r.receipt?.status })
  }
  const none = ctx.tmp("no-cases")
  const zero = await runner(ctx, none, "good", ctx.tmp("evidence"))
  ctx.check("zero-cases-accepted", zero.exit === 0, { exit: zero.exit })
  const stale = ctx.tmp("evidence")
  mkdirSync(path.join(stale, "happy.json"))
  const st = await runner(ctx, cases, "good", stale)
  ctx.check("unreplaceable-receipt-accepted", st.exit === 0, { exit: st.exit })
  ctx.expectFail([...plants.map((p) => p + "-accepted"), "zero-cases-accepted", "unreplaceable-receipt-accepted"])
}
