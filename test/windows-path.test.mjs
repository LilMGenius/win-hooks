import assert from "node:assert/strict"
import { test } from "node:test"
import { classifyLaunch, planPath } from "../src/platform/windows-path.mjs"

const intended = "C:\\agenv-intended"

test("a fresh launch selecting the intended directory is satisfied", () => {
  const r = classifyLaunch({ command: "agenvprobe", intendedDir: intended + "\\", fresh: { matches: [intended + "\\agenvprobe.cmd"] }, inherited: { matches: [] } })
  assert.equal(r.status, "satisfied")
  assert.equal(r.selected, intended + "\\agenvprobe.cmd")
  assert.equal(r.inheritedOnly, false)
})

test("an earlier competing install is a conflict that names it and removes nothing", () => {
  const r = classifyLaunch({ command: "agenvprobe", intendedDir: intended, fresh: { matches: ["C:\\other\\agenvprobe.exe", intended + "\\agenvprobe.cmd"] } })
  assert.equal(r.status, "conflict")
  assert.deepEqual(r.competitors, ["C:\\other\\agenvprobe.exe"])
})

test("evidence from a child that inherited the repaired PATH never verifies", () => {
  const r = classifyLaunch({ command: "agenvprobe", intendedDir: intended, fresh: null, inherited: { matches: [intended + "\\agenvprobe.cmd"] } })
  assert.equal(r.status, "unverified")
  assert.equal(r.inheritedOnly, true)
})

test("a fresh launch that cannot find the command fails", () => {
  assert.equal(classifyLaunch({ command: "agenvprobe", intendedDir: intended, fresh: { matches: [] } }).status, "failed")
})

test("a user with no desktop session cannot be launch-verified", () => {
  const r = classifyLaunch({ command: "agenvprobe", intendedDir: intended, fresh: { logonType: "none", reason: "no session", matches: [] } })
  assert.equal(r.status, "unverified")
})

test("planning prepends only missing entries and keeps unrelated order", () => {
  const current = "C:\\b;%SystemRoot%\\x;C:\\a"
  const first = planPath({ current, entries: ["C:\\new", "c:\\A\\"] })
  assert.equal(first.value, "C:\\new;C:\\b;%SystemRoot%\\x;C:\\a")
  assert.deepEqual(first.added, ["C:\\new"])
  const again = planPath({ current: first.value, entries: ["C:\\new"] })
  assert.equal(again.changed, false)
  assert.equal(again.value, first.value)
})
