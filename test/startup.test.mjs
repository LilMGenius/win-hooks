import assert from "node:assert/strict"
import { test } from "node:test"
import { classifyStop, definition, ownedName, ownedProcesses, reconcileVersion } from "../src/platform/startup.mjs"

test("every registered name carries the agenv- prefix and nothing else is accepted", () => {
  assert.equal(ownedName("cli-proxy-api"), "agenv-cli-proxy-api")
  assert.throws(() => ownedName("Cli Proxy"), /plain/)
  assert.throws(() => definition("win32", { name: "UnrelatedTask", shim: "C:\\x\\shim.cmd" }), /agenv-/)
})

test("a pointer naming a removed version is repointed to the newest existing executable", () => {
  const r = reconcileVersion({ current: "3.0.0", versions: [{ version: "1.0.0", executable: true }, { version: "2.10.0", executable: true }, { version: "2.9.0", executable: true }, { version: "3.0.0", executable: false }] })
  assert.deepEqual([r.status, r.current, r.repointedFrom], ["changed", "2.10.0", "3.0.0"])
  assert.equal(reconcileVersion({ current: "1.0.0", versions: [{ version: "1.0.0", executable: true }] }).status, "satisfied")
  assert.equal(reconcileVersion({ current: "1.0.0", versions: [{ version: "1.0.0", executable: false }] }).status, "failed")
})

test("generated definitions name the stable shim, never a version directory", () => {
  const xml = definition("win32", { name: "agenv-qa", shim: "C:\\agenv\\agenv-qa.cmd" }).text
  assert.match(xml, /<Hidden>true<\/Hidden>/)
  assert.match(xml, /conhost\.exe/)
  assert.match(xml, /agenv-qa\.cmd/)
  const unit = definition("linux", { name: "agenv-qa", shim: "/opt/agenv/agenv-qa" }).text
  assert.match(unit, /^ExecStart=\/bin\/sh \/opt\/agenv\/agenv-qa$/m)
  assert.match(definition("darwin", { name: "agenv-qa", shim: "/opt/agenv/agenv-qa" }).text, /<string>agenv-qa<\/string>/)
})

test("processes started by the owned entry are told apart from an external session of the same program", () => {
  const procs = [
    { pid: 10, ppid: 1, args: "cmd /c C:\\agenv\\versions\\1.0.0\\app.cmd --agenv-owner agenv-qa" },
    { pid: 11, ppid: 10, args: "ping -n 600 127.0.0.1" },
    { pid: 20, ppid: 1, args: "cmd /c C:\\agenv\\versions\\1.0.0\\app.cmd" },
    { pid: 30, ppid: 1, args: "notepad.exe" },
  ]
  const r = ownedProcesses(procs, { name: "agenv-qa", versionsDir: "C:\\agenv\\versions" })
  assert.deepEqual(r.owned.sort(), [10, 11])
  assert.deepEqual(r.external, [20])
})

test("stopping with an external session alive is a conflict that leaves it running", () => {
  assert.equal(classifyStop({ ownedAfter: [], external: [20] }).status, "conflict")
  assert.equal(classifyStop({ ownedAfter: [], external: [] }).status, "satisfied")
  assert.equal(classifyStop({ ownedAfter: [11], external: [] }).status, "failed")
})
