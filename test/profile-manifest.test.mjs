// The data root's manifest.json is what load and save act on, so its shape is checked against
// schemas/profile-manifest.schema.json before either runs: a planted bad manifest is refused with
// the manifest's path and the field that failed, and nothing is read or written for it.
import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import os from "node:os"
import path from "node:path"
import { test } from "node:test"
import { fileURLToPath } from "node:url"

const BIN = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "bin", "agenv.mjs")

function world(t, manifest) {
  const dir = mkdtempSync(path.join(os.tmpdir(), "agenv-manifest-"))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const home = path.join(dir, "home")
  const data = path.join(dir, "data", "profile")
  mkdirSync(path.join(home, ".tool"), { recursive: true })
  mkdirSync(data, { recursive: true })
  writeFileSync(path.join(home, ".tool", "settings.json"), '{"a":1}')
  writeFileSync(path.join(data, "manifest.json"), JSON.stringify(manifest, null, 2))
  const run = (...args) => spawnSync(process.execPath, [BIN, ...args, "--data-root", data, "--state-root", path.join(dir, "state")], { encoding: "utf8", env: { ...process.env, HOME: home, USERPROFILE: home, AGENV_DATA_ROOT: "" } })
  return { dir, data, run }
}

const good = { files: [{ repo: "configs/tool/settings.json", live: "{HOME}/.tool/settings.json", optional: true }], dirs: [], tools: [] }

for (const [what, manifest, field] of [
  ["a repo path that climbs out of the data root", { ...good, files: [{ repo: "configs/../../escaped.json", live: "{HOME}/.tool/settings.json" }] }, "/files/0/repo"],
  ["a tool id that is not an adapter id", { ...good, tools: [{ id: "../evil", version: "1.0.0" }] }, "/tools/0/id"],
  ["a file entry that is not an object", { ...good, files: ["configs/tool/settings.json"] }, "/files/0"],
  ["an autostart override for a native service", { ...good, autostart: { bsk: "logon" } }, "/autostart/bsk"],
  ["an arbitrary autostart command", { ...good, autostart: { ima2: { command: "other" } } }, "/autostart/ima2"],
]) {
  test("load and save refuse " + what + ", naming the manifest and the field", (t) => {
    const w = world(t, manifest)
    for (const cmd of ["load", "save"]) {
      const r = w.run(cmd)
      assert.equal(r.status, 2, cmd + " exit " + r.status + ": " + r.stdout + r.stderr)
      const said = r.stdout + r.stderr
      assert.ok(said.includes(path.join(w.data, "manifest.json")), cmd + " did not name the manifest: " + said)
      assert.ok(said.includes(field), cmd + " did not name " + field + ": " + said)
    }
    assert.equal(existsSync(path.join(w.dir, "data", "escaped.json")), false)
  })
}

test("a well-formed manifest still loads and saves", (t) => {
  const w = world(t, good)
  assert.equal(w.run("load").status, 0)
  assert.equal(w.run("save").status, 3)
})
