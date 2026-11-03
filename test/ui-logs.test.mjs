import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import os from "node:os"
import path from "node:path"
import { test } from "node:test"
import { fileURLToPath } from "node:url"
import { summarize } from "../scripts/ui-logs.mjs"

const SCRIPT = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "scripts", "ui-logs.mjs")
const line = (o) => JSON.stringify({ at: "2026-11-04T01:00:00.000Z", method: "GET", route: "/api/status", status: 200, durationMs: 10, outcome: "ok", ...o })

test("a day's requests are counted per route and status, with latency and every error cause", () => {
  const lines = [line({ durationMs: 5 }), line({ durationMs: 15 }), line({ durationMs: 95 }), line({ route: "/api/load/apply", method: "POST", status: 409, outcome: "conflict" }), line({ status: 401, outcome: "refused", error: "missing or wrong authorization" }), line({ status: 500, outcome: "error", error: "EGIT: git exited 128" }), "{torn"]
  const s = summarize(lines)
  assert.equal(s.requests, 6)
  assert.equal(s.unreadable, 1)
  assert.deepEqual(s.routes.find((r) => r.route === "GET /api/status"), { route: "GET /api/status", requests: 5, statuses: { 200: 3, 401: 1, 500: 1 }, p50Ms: 10, p95Ms: 95 })
  assert.deepEqual(s.errors, [{ cause: "EGIT: git exited 128", count: 1 }])
  assert.deepEqual(s.refusals, [{ cause: "missing or wrong authorization", count: 1 }])
})

test("the CLI reads the Seoul-day file of a directory and prints JSON", () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "agenv-ui-logs-"))
  try {
    mkdirSync(dir, { recursive: true })
    writeFileSync(path.join(dir, "ui-2026-11-04.jsonl"), [line({}), line({ status: 404, outcome: "refused", error: "not found", route: "static" })].join("\n") + "\n")
    const out = JSON.parse(execFileSync(process.execPath, [SCRIPT, "--dir", dir, "--day", "2026-11-04"]).toString())
    assert.equal(out.day, "2026-11-04")
    assert.equal(out.requests, 2)
  } finally { rmSync(dir, { recursive: true, force: true }) }
})
