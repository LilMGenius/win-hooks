// Rules every adapter folder carrying its own cells keeps: each cell names one of the folder's own
// adapters, every operation cites an https source, a cell its declarations close (unsupported,
// not-applicable) is written with that status, and a promoted cell names the receipt behind it.
// Detection evidence never promotes another operation.
import assert from "node:assert/strict"
import { existsSync, readdirSync, readFileSync } from "node:fs"
import path from "node:path"
import { test } from "node:test"
import { fileURLToPath, pathToFileURL } from "node:url"
import { SUPPORT_STATUSES, loadSupport, supportCell } from "../../src/inventory.mjs"
import { declaredCells } from "../../src/lifecycle.mjs"

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..")
const has = (d, f) => existsSync(path.join(ROOT, "adapters", d, f))
const folders = readdirSync(path.join(ROOT, "adapters"), { withFileTypes: true }).filter((d) => d.isDirectory() && has(d.name, "adapter.mjs") && has(d.name, "support.json")).map((d) => d.name)
// The permission names a plan may carry, read from the schema compilePlan validates against.
const planSchema = JSON.parse(readFileSync(path.join(ROOT, "schemas", "plan.schema.json"), "utf8"))
const PERMISSIONS = (function find(node) {
  if (!node || typeof node !== "object") return null
  if (node.permissions?.items?.enum) return node.permissions.items.enum
  for (const v of Object.values(node)) { const hit = find(v); if (hit) return hit }
  return null
})(planSchema)

test("the plan schema names its permissions", () => assert.ok(Array.isArray(PERMISSIONS) && PERMISSIONS.includes("network")))

for (const folder of folders) {
  test(folder + ": cells are its own, sourced, agree with its declarations and name their evidence", async () => {
    const mod = await import(pathToFileURL(path.join(ROOT, "adapters", folder, "adapter.mjs")).href)
    const own = JSON.parse(readFileSync(path.join(ROOT, "adapters", folder, "support.json"), "utf8"))
    const support = loadSupport()
    const ids = new Set(mod.adapters.map((a) => a.id))
    for (const a of mod.adapters) {
      for (const d of Object.values(a.operations).flat()) assert.match(d.source ?? "", /^https:\/\//, a.id + " has an operation without an https source")
      for (const d of Object.values(a.operations).flat()) for (const p of d.permissions ?? []) assert.ok(PERMISSIONS.includes(p), a.id + " asks for permission " + p + ", which plan.schema.json does not allow")
      const closed = (s) => ["unsupported", "not-applicable"].includes(s)
      for (const want of declaredCells(a)) {
        const got = supportCell(support, { adapter: a.id, os: want.os, arch: "x64", operation: want.operation })
        // A closed declaration is a closed cell; an operation only a person takes is never promoted.
        if (closed(want.status)) assert.ok(closed(got.status), [a.id, want.os, want.operation, got.status].join(" "))
        else assert.ok(!["verified", "experimental"].includes(got.status), [a.id, want.os, want.operation, got.status].join(" "))
      }
    }
    for (const c of own.cells) {
      assert.ok(ids.has(c.adapter), folder + "/support.json names " + c.adapter)
      assert.ok(SUPPORT_STATUSES.includes(c.status), c.status)
      assert.ok(c.reason, "cell without a reason")
      // A receipt path under task-N (or a named task-N-<part> folder), then the tier it ran at:
      // "task-25/live-linux/happy.json tier G (...)" or "task-45-adapters/kiro/... (tier G, ...)".
      if (c.status === "verified") assert.match(c.evidence ?? "", /task-\d+(?:-[a-z]+)*\/\S+\.json\b.*\btier G\b/, [c.adapter, c.os, c.operation].join(" ") + " verified without a tier G receipt")
      if (c.status === "verified") assert.doesNotMatch(c.evidence ?? "", /\btier [FH]\b/, [c.adapter, c.os, c.operation].join(" ") + " verified from a tier F or H receipt")
      if (c.status === "experimental") assert.match(c.evidence ?? "", /task-\d+\b/, [c.adapter, c.os, c.operation].join(" ") + " experimental without a receipt")
      if (c.operation !== "detect" && ["verified", "experimental"].includes(c.status)) assert.doesNotMatch(c.evidence ?? "", /\bdetect\b/)
    }
  })
}
