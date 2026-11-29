import assert from "node:assert/strict"
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs"
import os from "node:os"
import path from "node:path"
import { after, test } from "node:test"
import { main } from "../scripts/qa.mjs"
import { refuseHostTarget, selectRung } from "../lab/driver.mjs"
import { validateGuestRecord } from "./helpers/harness.mjs"
import { writeCases } from "./helpers/fixtures.mjs"

const root = mkdtempSync(path.join(os.tmpdir(), "agenv-qa-test-"))
after(() => rmSync(root, { recursive: true, force: true }))
const cases = writeCases(path.join(root, "cases"), ["good", "nonzero", "killed", "digest", "empty", "throws"])
const sink = { write() {} }

async function qa(caseName, extra = [], dir = cases) {
  const evidence = mkdtempSync(path.join(root, "ev-"))
  const code = await main(["--cases-dir", dir, "--case", caseName, "--variant", "happy", "--evidence-dir", evidence, ...extra], { stdout: sink, stderr: sink })
  let receipt = null
  try { receipt = JSON.parse(readFileSync(path.join(evidence, "happy.json"), "utf8")) } catch {}
  return { code, receipt, evidence }
}

test("an honest case passes with an observed receipt", async () => {
  const { code, receipt } = await qa("good")
  assert.equal(code, 0)
  assert.equal(receipt.status, "pass")
  assert.equal(receipt.commands[0].exit, 0)
  assert.equal(receipt.commands[0].stdout.bytes, 2)
})

for (const [name, status] of [["nonzero", "fail"], ["killed", "fail"], ["digest", "fail"], ["throws", "fail"], ["empty", "unmeasured"]]) {
  test(name + " never reports pass", async () => {
    const { code, receipt } = await qa(name)
    assert.equal(code, 1)
    assert.equal(receipt.status, status)
  })
}

test("a process killed by its watchdog is recorded as timed out", async () => {
  const { receipt } = await qa("killed")
  assert.equal(receipt.commands[0].timedOut, true)
  assert.ok(receipt.commands[0].durationMs < 30_000)
})

test("zero registered cases is an error", async () => {
  const empty = path.join(root, "none")
  mkdirSync(empty, { recursive: true })
  assert.equal((await qa("good", [], empty)).code, 2)
})

test("a receipt the runner cannot replace fails the run", async () => {
  const evidence = mkdtempSync(path.join(root, "stale-"))
  mkdirSync(path.join(evidence, "happy.json"))
  const code = await main(["--cases-dir", cases, "--case", "good", "--variant", "happy", "--evidence-dir", evidence], { stdout: sink, stderr: sink })
  assert.equal(code, 1)
})

test("--live refuses this host and the operator's account", async () => {
  for (const target of ["localhost", os.hostname(), os.userInfo().username, ""]) {
    assert.equal((await qa("good", ["--live", target])).code, 2, target)
  }
  assert.ok(refuseHostTarget("clean-windows-guest") === null)
})

test("a guest receipt needs backend, build, snapshot and restore before run", () => {
  const g = { backend: "hyperv", guestName: "g", guestBuild: "26300.1", snapshotId: "s", restoredAt: "2026-11-03T00:00:00Z", runStartedAt: "2026-11-03T00:00:01Z" }
  assert.equal(validateGuestRecord(g), null)
  assert.match(validateGuestRecord({ ...g, snapshotId: undefined }), /snapshotId/)
  assert.match(validateGuestRecord({ ...g, restoredAt: "2026-11-03T00:00:02Z" }), /precede/)
  assert.match(validateGuestRecord({ ...g, evaluation: { expires: "2026-11-02T00:00:00Z" } }), /expired/)
})

test("the probe picks the rung the host supports", () => {
  const pro = { platform: "win32", hyperV: { feature: "enabled", service: "running" }, sandbox: { feature: "enabled", exe: true }, whp: "disabled" }
  assert.deepEqual([selectRung(pro).rung, selectRung(pro).quickRunner], ["hyperv", "sandbox"])
  const home = { platform: "win32", hyperV: { feature: "absent", service: "absent" }, whp: "disabled", virtualbox: { installed: false }, qemu: { installed: false } }
  assert.equal(selectRung(home).actions[0].status, "needs-consent")
  const denied = selectRung(home, { consent: "denied" })
  assert.deepEqual([denied.rung, denied.windowsCell], ["emulation", "unverified"])
  assert.equal(selectRung({ ...home, whp: "enabled", virtualbox: { installed: true } }).rung, "virtualbox")
})
