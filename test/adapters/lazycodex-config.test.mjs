// A restored config.toml can name a model_catalog_json that does not exist yet (opencodex writes
// ~/.codex/opencodex-catalog.json); codex then fails every command with only "os error 2", so the
// lazycodex install names the file and its owner before starting codex (task-45 live load).
import assert from "node:assert/strict"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import os from "node:os"
import path from "node:path"
import { test } from "node:test"

test("lazycodex install names a model_catalog_json that does not exist instead of running codex", async (t) => {
  const L = await import("../../src/lifecycle.mjs")
  const { adapters } = await import("../../adapters/lazycodex/adapter.mjs")
  const home = mkdtempSync(path.join(os.tmpdir(), "agenv-lazy-cfg-"))
  t.after(() => rmSync(home, { recursive: true, force: true }))
  const codexHome = path.join(home, ".codex")
  mkdirSync(codexHome)
  const catalog = path.join(codexHome, "opencodex-catalog.json")
  writeFileSync(path.join(codexHome, "config.toml"), "model = \"x\"\nmodel_catalog_json = " + JSON.stringify(catalog) + "\n")
  const looked = []
  const ctx = { platform: process.platform, home, env: { CODEX_HOME: codexHome, CODEX_LOCAL_BIN_DIR: path.join(home, "bin"), PATH: "" }, freshWhich: async (c) => { looked.push(c); return null } }
  const r = await L.applyOperation(adapters[0], "install", ctx, { version: "5.1.59" })
  assert.equal(r.status, "failed")
  assert.match(r.summary, /model_catalog_json/)
  assert.ok(r.summary.includes(catalog), r.summary)
  assert.match(r.summary, /opencodex/)
  assert.deepEqual(looked, ["ocx"], "only opencodex, which writes the catalog, may be looked up before codex: " + looked.join(","))
})
