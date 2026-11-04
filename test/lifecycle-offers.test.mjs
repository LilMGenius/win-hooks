// A route whose offers check could not answer is a failure with its cause, never "not offered".
import assert from "node:assert/strict"
import os from "node:os"
import { test } from "node:test"
import { lifecycleAdapter, preflight, route, unsupported } from "../src/lifecycle.mjs"

test("preflight: an offers check that throws blocks with its cause, never as an unavailable version", async () => {
  const src = "https://example.invalid"
  const none = unsupported("not part of this fixture", src)
  const a = lifecycleAdapter({ id: "faketool", commands: ["faketool"], detect: async () => ({ id: "faketool", installed: false }), sources: [src], operations: {
    install: route({ os: ["windows", "macos", "linux"], name: "winget Fake.Tool", manager: "winget", pin: "exact", offers: async () => { throw Object.assign(new Error("winget show timed out"), { code: "ETIMEDOUT" }) }, source: src, plan: () => [] }),
    configure: none, update: none, repair: none, auth: none, service: none, uninstall: none,
  } })
  const pf = await preflight(a, "install", { platform: process.platform, home: os.tmpdir(), env: {} }, { version: "1.2.3" }, { installed: false })
  assert.equal(pf.status, "blocked")
  assert.equal(pf.blocked.code, "offer-unreadable", JSON.stringify(pf.blocked))
  assert.match(pf.blocked.reason, /winget show timed out/)
})
