// Task 12's load as a repeatable case. A driver process plans and applies a saved profile onto a
// disposable home twice: the first run changes exactly the differing declared files and leaves
// every other file alone, the second has nothing to do. Failure edits one planned target after
// planning and interrupts the run after its first write: the edited file is a conflict and kept,
// the run is incomplete, and the write it made still rolls back from its owned copy.
import { createHash } from "node:crypto"
import { mkdirSync, readFileSync, writeFileSync } from "node:fs"
import path from "node:path"
import { pathToFileURL } from "node:url"
import { ROOT } from "../helpers/harness.mjs"

export const name = "load"
export const tier = "F"

const DRIVER = [
  "const [mod, home, dataRoot, variant] = process.argv.slice(1)",
  "const { planLoad, applyLoad } = await import(mod + 'load.mjs')",
  "const { openJournal } = await import(mod + 'journal.mjs')",
  "const { rollback } = await import(mod + 'rollback.mjs')",
  "const { loadSupport } = await import(mod + 'inventory.mjs')",
  "const fs = await import('node:fs'); const path = await import('node:path')",
  "const profile = JSON.parse(fs.readFileSync(path.join(dataRoot, 'manifest.json'), 'utf8'))",
  "const stateRoot = path.join(home, 'state'); const journal = openJournal({ stateRoot, home })",
  "const out = {}",
  "const planned = planLoad({ dataRoot, profile, home, support: loadSupport() })",
  "out.planned = planned.plan.actions.map((a) => a.action.inputs.repo)",
  "if (variant === 'happy') {",
  "  out.first = (await applyLoad({ planned, approval: planned.digest, stateRoot, journal })).results.map((r) => r.status)",
  "  const again = planLoad({ dataRoot, profile, home, support: loadSupport() })",
  "  out.second = (await applyLoad({ planned: again, approval: again.digest, stateRoot, journal })).results.map((r) => r.status)",
  "} else {",
  "  fs.writeFileSync(path.join(home, '.tool', 'settings.json'), 'edited after planning')",
  "  const controller = new AbortController(); let receipts = 0",
  "  const watching = { ...journal, operation(e) { journal.operation(e); if (e.type === 'receipt' && ++receipts === 1) controller.abort() } }",
  "  const r = await applyLoad({ planned, approval: planned.digest, stateRoot, journal: watching, signal: controller.signal, runId: 'case-run' })",
  "  out.first = r.results.map((x) => x.status)",
  "  out.rollback = rollback({ journal, runId: 'case-run' }).map((x) => x.status)",
  "}",
  "console.log(JSON.stringify(out))",
].join("\n")

const sha = (f) => createHash("sha256").update(readFileSync(f)).digest("hex")
const put = (root, rel, text) => { mkdirSync(path.dirname(path.join(root, rel)), { recursive: true }); writeFileSync(path.join(root, rel), text) }

function setup(ctx) {
  const home = ctx.tmp("home")
  const dataRoot = ctx.tmp("data")
  put(dataRoot, "manifest.json", JSON.stringify({ files: [{ repo: "configs/tool/settings.json", live: "{HOME}/.tool/settings.json", rewritePaths: true }], dirs: [{ repo: "configs/tool/rules", live: "{HOME}/.tool/rules" }] }))
  put(dataRoot, "configs/tool/settings.json", '{"cache":"{{HOME_FS}}/.tool/cache"}')
  put(dataRoot, "configs/tool/rules/a.rules", "allow a")
  put(dataRoot, "configs/tool/rules/b.rules", "allow b")
  put(home, ".tool/settings.json", '{"cache":"old"}')
  put(home, ".tool/unrelated.json", "mine")
  return { home, dataRoot }
}

async function drive(ctx, home, dataRoot, variant) {
  const mod = pathToFileURL(path.join(ROOT, "src") + path.sep).href
  const r = await ctx.run(process.execPath, ["--input-type=module", "-e", DRIVER, mod, home, dataRoot, variant], { env: ctx.env(), timeoutMs: 60_000 })
  return JSON.parse(r.stdout.toString().trim().split("\n").pop())
}

export async function happy(ctx) {
  const { home, dataRoot } = setup(ctx)
  const unrelated = sha(path.join(home, ".tool", "unrelated.json"))
  const out = await drive(ctx, home, dataRoot, "happy")
  ctx.check("first-load-changed", out.planned.length === 3 && out.first.every((s) => s === "changed"), out)
  ctx.check("unrelated-untouched", sha(path.join(home, ".tool", "unrelated.json")) === unrelated, null)
  ctx.check("second-load-noop", out.second.length === 0, out.second)
  ctx.check("bytes-restored", readFileSync(path.join(home, ".tool", "rules", "b.rules"), "utf8") === "allow b", null)
}

export async function failure(ctx) {
  const { home, dataRoot } = setup(ctx)
  const out = await drive(ctx, home, dataRoot, "failure")
  ctx.check("first-load-changed", out.first.every((s) => s === "changed"), out.first)
  // Action order follows action ids, which depend on this machine's home, so the interruption may
  // land before or after the edited target is reached; either way it must not be written.
  ctx.check("edited-target-not-written", out.first.includes("conflict") || out.first.includes("cancelled"), out.first)
  ctx.check("edited-target-kept", readFileSync(path.join(home, ".tool", "settings.json"), "utf8") === "edited after planning", null)
  ctx.check("interruption-stopped-work", out.first.includes("cancelled"), out.first)
  ctx.check("owned-write-rolls-back", out.rollback.length === 1 && out.rollback[0] === "changed", out.rollback)
  ctx.expectFail(["first-load-changed"])
}
