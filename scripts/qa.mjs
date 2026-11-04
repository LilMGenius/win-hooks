#!/usr/bin/env node
// Runs one registered scenario case and writes its receipt from observed results only.
//   node scripts/qa.mjs --case NAME --variant happy|failure --evidence-dir DIR [--live GUEST] [--param k=v]...
//   node scripts/qa.mjs --list
//   node scripts/qa.mjs --report --evidence-dir E --out E/final/compliance.md [--plan P] [--q DIR] [--d DIR]  (scripts/qa-report.mjs)
// Exit 0: the receipt matched its variant (happy passed, failure failed on its planted defects).
// Exit 1: it did not. Exit 2: invalid input, including no case to run or a live target that is this
// host. Exit 3: inconclusive (missing guest, permission or network), which is never a pass.
import { realpathSync } from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { parseArgs } from "node:util"
import { CASES_DIR, VARIANTS, loadCases, runCase, writeReceipt } from "../test/helpers/harness.mjs"
import { refuseHostTarget } from "../lab/driver.mjs"
import { getGuest } from "../lab/registry.mjs"

class UsageError extends Error {}

export async function main(argv, { stdout = process.stdout, stderr = process.stderr } = {}) {
  let values
  try {
    ;({ values } = parseArgs({
      args: argv,
      options: {
        case: { type: "string" },
        variant: { type: "string" },
        "evidence-dir": { type: "string" },
        live: { type: "string" },
        param: { type: "string", multiple: true },
        "cases-dir": { type: "string" },
        "timeout-ms": { type: "string" },
        list: { type: "boolean" },
        report: { type: "boolean" },
        out: { type: "string" },
        plan: { type: "string" },
        q: { type: "string" },
        d: { type: "string" },
      },
      strict: true,
    }))
  } catch (e) {
    stderr.write(e.message + "\n")
    return 2
  }
  try {
    if (values.report) {
      if (!values["evidence-dir"] || !values.out) throw new UsageError("--report needs --evidence-dir and --out")
      const { report } = await import("./qa-report.mjs")
      const pick = (v, env) => (v ?? process.env[env]) && path.resolve(v ?? process.env[env])
      const d = await report({ evidenceDir: values["evidence-dir"], out: values.out, plan: pick(values.plan, "AGENV_PLAN"), q: pick(values.q, "AGENV_Q_ROOT"), d: pick(values.d, "AGENV_D_ROOT") })
      const gaps = d.tasks.filter((t) => t.gaps.length).length
      for (const k of ["P", "Q", "D"]) stdout.write(k + " " + (d.trees[k].head ?? d.trees[k].note) + "\n")
      stdout.write("tasks with gaps " + gaps + ", flagged receipts " + d.flagged.length + ", support cells lacking fields " + d.supportCells.gaps + " -> " + values.out + "\n")
      return gaps || d.flagged.length || d.supportCells.gaps ? 1 : 0
    }
    const cases = await loadCases(values["cases-dir"] ? path.resolve(values["cases-dir"]) : CASES_DIR)
    if (cases.size === 0) throw new UsageError("no cases are registered; zero-case execution is an error")
    if (values.list) {
      for (const [name, mod] of cases) stdout.write(name + " tier " + mod.tier + (mod.live ? " live" : "") + "\n")
      return 0
    }
    if (!values.case) throw new UsageError("--case is required")
    const mod = cases.get(values.case)
    if (!mod) throw new UsageError("no case named " + values.case + "; registered: " + [...cases.keys()].join(", "))
    if (!VARIANTS.includes(values.variant)) throw new UsageError("--variant must be happy or failure")
    if (!values["evidence-dir"]) throw new UsageError("--evidence-dir is required")
    const params = Object.fromEntries((values.param ?? []).map((p) => {
      const i = p.indexOf("=")
      if (i < 1) throw new UsageError("--param takes key=value: " + p)
      return [p.slice(0, i), p.slice(i + 1)]
    }))
    let live = null
    if (values.live !== undefined) {
      const refusal = refuseHostTarget(values.live)
      if (refusal) throw new UsageError("--live refused: " + refusal + "; live runs target a registered clean guest only")
      if (typeof mod.live !== "function") throw new UsageError("case " + mod.name + " has no live mode")
      live = { guest: values.live, record: getGuest(values.live), variant: values.variant }
    }
    const timeoutMs = values["timeout-ms"] ? Number(values["timeout-ms"]) : undefined
    const receipt = await runCase(mod, { variant: values.variant, params, live, timeoutMs })
    const file = writeReceipt(path.resolve(values["evidence-dir"]), receipt)
    const failed = receipt.checks.filter((c) => !c.ok).map((c) => c.id)
    stdout.write(receipt.case + " " + receipt.variant + " tier " + receipt.tier + ": " + receipt.status + (failed.length ? " (failed: " + failed.join(", ") + ")" : "") + (receipt.inconclusive.length ? " (" + receipt.inconclusive.join("; ") + ")" : "") + " -> " + file + "\n")
    if (receipt.status === "inconclusive") return 3
    return receipt.ok ? 0 : 1
  } catch (e) {
    stderr.write((e instanceof UsageError ? "" : "qa: ") + e.message + "\n")
    return e instanceof UsageError ? 2 : 1
  }
}

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exitCode = await main(process.argv.slice(2))
  // The receipt is written; a child or socket a case leaked must not keep the run alive.
  setTimeout(() => { process.stderr.write("qa: a case left a process or socket open; exiting\n"); process.exit() }, 5000).unref()
}
