import { test } from "node:test"
import assert from "node:assert/strict"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import os from "node:os"
import path from "node:path"
import { planTasks, report } from "../scripts/qa-report.mjs"

const receipt = (o) => JSON.stringify({ schema: 1, case: "c", tier: "F", inconclusive: [], ok: true, ...o })
const put = (root, rel, text) => { mkdirSync(path.dirname(path.join(root, rel)), { recursive: true }); writeFileSync(path.join(root, rel), text) }

test("the F1 report finds missing receipts, clean-host gaps, non-macOS inconclusives and bare support cells", async (t) => {
  const E = mkdtempSync(path.join(os.tmpdir(), "agenv-report-"))
  t.after(() => rmSync(E, { recursive: true, force: true }))
  put(E, "task-1/happy.json", receipt({ variant: "happy", status: "pass" }))
  put(E, "task-1/failure.json", receipt({ variant: "failure", status: "fail" }))
  put(E, "task-2/happy.json", receipt({ variant: "happy", status: "pass" }))
  put(E, "task-2/failure.json", JSON.stringify({ note: "a summary someone wrote" }))
  put(E, "task-3/happy.json", receipt({ variant: "happy", status: "inconclusive", ok: false, inconclusive: ["no guest named x"] }))
  put(E, "task-3/mac/happy.json", receipt({ variant: "happy", status: "inconclusive", ok: false, inconclusive: ["macOS may only be virtualized on Apple hardware"] }))
  put(E, "task-3/failure.json", receipt({ variant: "failure", status: "fail" }))
  put(E, "task-4-live/happy.json", receipt({ variant: "happy", status: "pass", tier: "G", guest: { backend: "hyperv", guestName: "g", snapshotId: "s1" } }))
  put(E, "task-4/failure.json", receipt({ variant: "failure", status: "fail" }))
  const plan = path.join(E, "plan.md")
  writeFileSync(plan, ["- [ ] 1. One", "  - Acceptance: works on a clean guest.", "- [ ] 4. Four", "  - QA: run it; live supported-route launch.", "- [ ] 5. Five", "  - QA: use a stub, not a live PR.", "## Final verification wave"].join("\n"))
  const support = { cells: [{ adapter: "a", reason: "r", evidence: "e", revision: "abc" }, { adapter: "b", reason: "r" }] }
  const d = await report({ evidenceDir: E, out: path.join(E, "final", "compliance.md"), plan, support })
  const gaps = (n) => d.tasks[n - 1].gaps
  assert.deepEqual(gaps(1), ["clean-host acceptance without a tier-G receipt naming backend and base snapshot"])
  assert.deepEqual(gaps(2), ["no failure receipt"])
  assert.deepEqual(gaps(3), ["no passing happy receipt"])
  assert.deepEqual(gaps(4), [], "a task-<N>-suffix folder counts for task N")
  assert.equal(d.tasks[4].cleanHost, false, "a live PR is not a live clause")
  assert.deepEqual(d.flagged.map((r) => r.rel), ["task-3/happy.json"], "the macOS cell is declared, the other is not")
  assert.deepEqual([d.supportCells.gaps, Object.keys(d.supportCells.byAdapter)], [1, ["b"]])
  assert.equal(planTasks("- [ ] 7. Seven\n  - QA: x\n- [ ] F1. y").get(7), "Seven\n  - QA: x")
})

