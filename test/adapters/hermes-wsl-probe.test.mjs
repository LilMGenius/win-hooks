// hermes-wsl reads its state through wsl.exe; a wsl call that timed out answered nothing, so it must
// be a detection failure with its cause, never "WSL absent" or "hermes not installed" (F2 pre-pass).
// wsl is stubbed through ctx.wslRun; SystemRoot points at an empty folder so no run of this test
// ever starts the machine's own wsl.exe.
import assert from "node:assert/strict"
import { mkdtempSync, rmSync } from "node:fs"
import os from "node:os"
import path from "node:path"
import { test } from "node:test"

const LIST = Buffer.from("  NAME      STATE           VERSION\r\n* Ubuntu    Running         2\r\n", "utf16le").toString("latin1")
const ok = (text) => ({ exit: 0, timedOut: false, error: null, status: "satisfied", stdout: { text } })
const timedOut = { exit: null, timedOut: true, error: "timeout", status: "failed", stdout: { text: "" } }

function setup(t) {
  const empty = mkdtempSync(path.join(os.tmpdir(), "agenv-no-sysroot-"))
  const saved = process.env.SystemRoot
  process.env.SystemRoot = empty
  t.after(() => { process.env.SystemRoot = saved; rmSync(empty, { recursive: true, force: true }) })
  return { platform: "win32", home: empty, env: { SystemRoot: empty } }
}

test("hermes-wsl: a timed-out wsl -l -v is a detection failure", async (t) => {
  const { adapters } = await import("../../adapters/hermes/adapter.mjs")
  const ctx = { ...setup(t), wslRun: async () => timedOut }
  await assert.rejects(adapters[1].detect(ctx), (e) => e.code === "probe-failed" && /timed out/.test(e.message))
})

test("hermes-wsl: a timed-out hermes --version inside the distro is a detection failure", async (t) => {
  const { adapters } = await import("../../adapters/hermes/adapter.mjs")
  const ctx = { ...setup(t), wslRun: async (args) => (args[0] === "-l" ? ok(LIST) : timedOut) }
  await assert.rejects(adapters[1].detect(ctx), (e) => e.code === "probe-failed" && /hermes --version/.test(e.message))
})

test("hermes-wsl: an answered probe still reads absent or installed", async (t) => {
  const { adapters } = await import("../../adapters/hermes/adapter.mjs")
  const base = setup(t)
  const missing = await adapters[1].detect({ ...base, wslRun: async (args) => (args[0] === "-l" ? ok(LIST) : { exit: 127, timedOut: false, error: null, status: "failed", stdout: { text: "" } }) })
  assert.equal(missing.installed, false)
  assert.equal(missing.environment.distro, "Ubuntu")
  const present = await adapters[1].detect({ ...base, wslRun: async (args) => (args[0] === "-l" ? ok(LIST) : ok("Hermes Agent v0.22.6")) })
  assert.equal(present.installed, true)
})
