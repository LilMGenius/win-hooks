// The plan's F1 compliance report: reads every receipt under an evidence directory laid out as
// task-<N>[-suffix]/... and writes one markdown report (plus a .json beside it) that says, for each
// of the 46 implementation tasks, whether a passing happy and a matched failure receipt exist, which
// receipts are unmeasured or inconclusive outside the declared macOS cells, whether a task whose
// acceptance names a clean host holds a tier-G receipt naming its backend and base snapshot, and
// which support cells lack a reason or an evidence revision. Its header records the HEAD and the
// porcelain of the product checkout and, when named, the personal (Q) and ontology (D) checkouts.
// It judges only receipts the harness wrote (schema, variant, status); a hand-written summary is
// listed as such and never counts as a receipt.
//   node scripts/qa.mjs --report --evidence-dir E --out E/final/compliance.md [--plan <plan.md>] [--q <dir>] [--d <dir>]
// The plan, Q and D may also come from AGENV_PLAN, AGENV_Q_ROOT and AGENV_D_ROOT.
import { execFileSync } from "node:child_process"
import { existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), "..")
export const TASKS = 46
const MACOS = /macOS|Apple hardware|darwin/i
// A clean host is named outright, or as the QA line's live clause ("...; live supported-route launch",
// "plus isolated live version check"); "missing live evidence" and "not a live PR" are not that clause.
const CLEAN_HOST = /clean[- ](guest|host|machine|Windows|Linux|VM)|tier[- ]?G\b|--live\b|(;|plus)\s+(native |isolated )?live\b/i

function files(dir) {
  if (!existsSync(dir)) return []
  return readdirSync(dir).flatMap((n) => { const p = path.join(dir, n); return statSync(p).isDirectory() ? files(p) : [p] })
}
const readJson = (f) => { try { return JSON.parse(readFileSync(f, "utf8")) } catch { return null } }
const isReceipt = (j) => j && typeof j === "object" && typeof j.schema !== "undefined" && typeof j.variant === "string" && typeof j.status === "string"

function tree(dir) {
  if (!dir || !existsSync(dir)) return { dir: dir ?? null, head: null, porcelain: null, note: dir ? "not found" : "not given" }
  const git = (...a) => execFileSync("git", ["-C", dir, ...a], { encoding: "utf8", windowsHide: true }).trim()
  try { const p = git("status", "--porcelain"); return { dir: path.basename(dir), head: git("rev-parse", "HEAD"), porcelain: p ? p.split(/\r?\n/).length : 0 } }
  catch (e) { return { dir: path.basename(dir), head: null, porcelain: null, note: e.message.split("\n")[0] } }
}

// Each task's text in the plan, keyed by number: from its "- [ ] N." line to the next task line.
export function planTasks(text) {
  const out = new Map()
  const lines = text.split(/\r?\n/)
  let n = null, buf = []
  const flush = () => { if (n !== null) out.set(n, buf.join("\n")) }
  for (const l of lines) {
    const m = l.match(/^- \[[ x]\] (\d+)\. (.*)$/)
    if (m || /^(- \[[ x]\] F\d|## )/.test(l)) { flush(); n = m ? Number(m[1]) : null; buf = m ? [m[2]] : []; continue }
    if (n !== null) buf.push(l)
  }
  flush()
  return out
}

// Whether the task's acceptance or QA asks for a clean host (the title and scope lines are not read).
const needsCleanHost = (text) => text.split("\n").filter((l) => /^\s+- (Acceptance|QA):/.test(l)).some((l) => CLEAN_HOST.test(l))

export async function report({ evidenceDir, out, plan, q, d, support }) {
  const E = path.resolve(evidenceDir)
  const dirs = existsSync(E) ? readdirSync(E).filter((n) => /^task-\d+(-|$)/.test(n)) : []
  const planText = plan && existsSync(plan) ? readFileSync(plan, "utf8") : null
  const tasksText = planText ? planTasks(planText) : new Map()
  const all = []
  const tasks = []
  for (let n = 1; n <= TASKS; n++) {
    const own = dirs.filter((x) => x === "task-" + n || x.startsWith("task-" + n + "-"))
    const found = own.flatMap((x) => files(path.join(E, x))).filter((f) => f.endsWith(".json"))
    const receipts = [], summaries = []
    for (const f of found) {
      const j = readJson(f)
      const rel = path.relative(E, f).replaceAll("\\", "/")
      if (isReceipt(j)) { const r = { rel, case: j.case, variant: j.variant, tier: j.tier, status: j.status, ok: j.ok === true, inconclusive: j.inconclusive ?? [], guest: j.guest ? { backend: j.guest.backend ?? null, name: j.guest.guestName ?? null, snapshot: j.guest.snapshotId ?? null } : null, end: j.end ?? null }; receipts.push(r); all.push({ task: n, ...r }) }
      else if (/(^|\/)(happy|failure)\.json$/.test(rel)) summaries.push(rel)
    }
    const outcome = readJson(path.join(E, "task-" + n, "outcome.json"))
    const happy = receipts.filter((r) => r.variant === "happy" && r.ok && r.status === "pass")
    const failure = receipts.filter((r) => r.variant === "failure" && r.ok)
    const text = tasksText.get(n) ?? null
    const clean = text ? needsCleanHost(text) : null
    const tierG = receipts.filter((r) => r.tier === "G" && r.ok && r.guest?.backend && r.guest?.snapshot)
    const gaps = []
    // Task 46's blocked branch: outcome.json and its non-mutating failure receipts stand in for happy.
    const blocked46 = n === 46 && outcome && /^refused/.test(outcome.branch ?? "") && outcome.archiveCalled === false
    if (!happy.length && !blocked46) gaps.push(receipts.some((r) => r.variant === "happy") ? "no passing happy receipt" : "no happy receipt")
    if (!failure.length) gaps.push(receipts.some((r) => r.variant === "failure") ? "no matched failure receipt" : "no failure receipt")
    if (clean && !tierG.length && !blocked46) gaps.push("clean-host acceptance without a tier-G receipt naming backend and base snapshot")
    if (summaries.length && !receipts.length) gaps.push("only hand-written summaries")
    tasks.push({ task: n, title: text ? text.split("\n")[0] : null, dirs: own, receipts: receipts.length, happy: happy.map((r) => r.rel), failure: failure.map((r) => r.rel), tierG: tierG.map((r) => r.rel + " (" + r.guest.name + ", " + r.guest.backend + ", base " + String(r.guest.snapshot).slice(0, 8) + ")"), cleanHost: clean, outcome: blocked46 ? outcome.branch : null, summaries, gaps })
  }
  const flagged = all.filter((r) => (r.status === "unmeasured" || r.status === "inconclusive") && !(r.inconclusive.length && r.inconclusive.every((x) => MACOS.test(x)) || MACOS.test(r.guest?.name ?? "") || /macos/i.test(r.rel)))
  const { loadSupport } = await import(path.join(ROOT, "src", "inventory.mjs").replaceAll("\\", "/").replace(/^([A-Za-z]:)/, "file:///$1"))
  const cells = (support ?? loadSupport()).cells
  // The plan asks every cell for a reason and an evidence revision; evidence itself is listed beside them.
  const cellGaps = cells.filter((c) => !c.reason || !(c.revision || c.evidenceRevision))
  const byAdapter = {}
  for (const c of cells) {
    if (c.reason && (c.revision || c.evidenceRevision) && (c.evidence || c.source)) continue
    const k = c.adapter
    byAdapter[k] ??= { cells: 0, noReason: 0, noEvidence: 0, noRevision: 0 }
    byAdapter[k].cells++
    if (!c.reason) byAdapter[k].noReason++
    if (!(c.evidence || c.source)) byAdapter[k].noEvidence++
    if (!(c.revision || c.evidenceRevision)) byAdapter[k].noRevision++
  }
  const trees = { P: tree(ROOT), Q: tree(q), D: tree(d) }
  const data = { generatedAt: new Date().toISOString(), evidenceDir: path.basename(E), plan: plan ? path.basename(plan) : null, trees, tasks, flagged, supportCells: { total: cells.length, gaps: cellGaps.length, byAdapter } }
  const md = render(data)
  if (out) { mkdirSync(path.dirname(path.resolve(out)), { recursive: true }); writeFileSync(out, md); writeFileSync(out.replace(/\.md$/, "") + ".json", JSON.stringify(data, null, 2) + "\n") }
  return data
}

function render(d) {
  const tg = d.tasks.filter((t) => t.gaps.length)
  const line = (k) => { const t = d.trees[k]; return "| " + k + " | " + (t.dir ?? "") + " | " + (t.head ?? "—") + " | " + (t.porcelain ?? "—") + (t.note ? " (" + t.note + ")" : "") + " |" }
  return [
    "# F1 compliance report",
    "",
    "Generated " + d.generatedAt + " by node scripts/qa.mjs --report from the receipts under " + d.evidenceDir + (d.plan ? ", reading task text from " + d.plan : "; no plan was given, so clean-host requirements were not read") + ".",
    "",
    "| Tree | Checkout | HEAD | Porcelain lines |",
    "| --- | --- | --- | --- |",
    line("P"), line("Q"), line("D"),
    "",
    "## Summary",
    "",
    "- Tasks with every receipt in place: " + (d.tasks.length - tg.length) + " of " + d.tasks.length + ".",
    "- Receipts unmeasured or inconclusive outside the macOS cells: " + d.flagged.length + ".",
    "- Support cells without a reason or an evidence revision: " + d.supportCells.gaps + " of " + d.supportCells.total + ".",
    "",
    "## Tasks",
    "",
    "| Task | Happy (passing) | Failure (matched) | Clean host | Tier-G receipts | Gaps |",
    "| --- | --- | --- | --- | --- | --- |",
    ...d.tasks.map((t) => "| " + t.task + " | " + (t.outcome ? "outcome.json: " + t.outcome : t.happy.length) + " | " + t.failure.length + " | " + (t.cleanHost === null ? "plan not read" : t.cleanHost ? "required" : "—") + " | " + t.tierG.length + " | " + (t.gaps.join("; ") || "none") + " |"),
    "",
    "## Unmeasured or inconclusive outside macOS",
    "",
    ...(d.flagged.length ? d.flagged.map((r) => "- task " + r.task + ": " + r.rel + " (" + r.case + " " + r.variant + ", " + r.status + "): " + (r.inconclusive.join("; ") || "no reason recorded")) : ["None."]),
    "",
    "## Support cells lacking a reason, evidence or evidence revision",
    "",
    "| Adapter | Cells | No reason | No evidence or source | No evidence revision |",
    "| --- | --- | --- | --- | --- |",
    ...Object.entries(d.supportCells.byAdapter).sort().map(([a, v]) => "| " + a + " | " + v.cells + " | " + v.noReason + " | " + v.noEvidence + " | " + v.noRevision + " |"),
    "",
  ].join("\n")
}

