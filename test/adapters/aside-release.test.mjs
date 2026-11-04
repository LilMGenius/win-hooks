// The founder's machine runs Aside CLI 1.26.1023.1115 while Aside's bootstrap install.ps1 only ever
// names its newest release, so an older pinned release installs from the per-architecture installer
// Aside publishes under releases.aside.com/cli, pinned by its own sha256 (task-45 live load).
import assert from "node:assert/strict"
import { test } from "node:test"

test("aside 1.26.1023.1115 installs on Windows from its own signed installer, pinned per architecture", async () => {
  const L = await import("../../src/lifecycle.mjs")
  const { adapters } = await import("../../adapters/aside/adapter.mjs")
  const a = adapters[0]
  for (const [arch, sha256] of [["x64", "f2a4aa9789584e7cde81623582627cbb3d8d35936c18ee0d893788ae1101b19d"], ["arm64", "d42eda51d668fdac9a48a238568308c5ed82057eac514108aa300dc888329c31"]]) {
    const p = L.planOperation(a, "install", { platform: "win32", arch, home: "C:\\agenv-test", env: {} }, { version: "1.26.1023.1115" })
    assert.equal(p.status, "planned", JSON.stringify(p))
    assert.equal(p.steps[0].script.url, "https://releases.aside.com/cli/AsideCLI-win-" + arch + "-1.26.1023.1115-install.ps1")
    assert.equal(p.steps[0].script.sha256, sha256)
  }
})

test("aside 1.26.1023.1115 has no pinned route off Windows, so it is refused there", async () => {
  const L = await import("../../src/lifecycle.mjs")
  const { adapters } = await import("../../adapters/aside/adapter.mjs")
  const pf = await L.preflight(adapters[0], "install", { platform: "linux", arch: "x64", home: "/srv/agenv-test", env: {} }, { version: "1.26.1023.1115" }, { installed: false })
  assert.equal(pf.blocked?.code, "no-digest")
})
