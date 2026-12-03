// A profile routed through opencodex restores a config.toml naming ~/.codex/opencodex-catalog.json,
// which only opencodex writes; Codex cannot load its config until it exists. lazycodex install has
// opencodex write it (ocx sync --local-only) before the first codex command, and fails naming
// opencodex when ocx is not there. Measured with opencodex 2.97.0 in a disposable home: sync wrote
// the catalog and codex plugin marketplace add then succeeded.
import assert from "node:assert/strict"
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import os from "node:os"
import path from "node:path"
import { test } from "node:test"
import { pathToFileURL } from "node:url"

const win = process.platform === "win32"
const exe = (n) => (win ? n + ".exe" : n)

function world(t, { withOcx }) {
  const dir = mkdtempSync(path.join(os.tmpdir(), "agenv-lazy-cat-"))
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }))
  const bin = path.join(dir, "bin")
  mkdirSync(bin)
  // codex and ocx are copies of node; the preload logs each start and, for ocx sync, writes the catalog.
  const log = path.join(dir, "log.txt")
  const preload = path.join(dir, "fake.mjs")
  writeFileSync(preload, [
    "import fs from 'node:fs'; import path from 'node:path'",
    "const name = path.basename(process.execPath).replace(/\\.exe$/i, '')",
    // A node copy reads its first argument as a script path, so argv[1] is that word made absolute.
    "const args = [path.basename(process.argv[1] ?? ''), ...process.argv.slice(2)]",
    "fs.appendFileSync(" + JSON.stringify(log) + ", name + ' ' + args.join(' ') + '\\n')",
    "if (name === 'ocx' && args[0] === 'sync') fs.writeFileSync(path.join(process.env.CODEX_HOME, 'opencodex-catalog.json'), '{\"models\":[{}]}')",
    "process.exit(0)",
  ].join("\n"))
  for (const n of ["codex", "git", ...(withOcx ? ["ocx"] : [])]) copyFileSync(process.execPath, path.join(bin, exe(n)))
  const home = path.join(dir, "home")
  const codexHome = path.join(home, ".codex")
  mkdirSync(codexHome, { recursive: true })
  const catalog = path.join(codexHome, "opencodex-catalog.json")
  writeFileSync(path.join(codexHome, "config.toml"), "model_catalog_json = " + JSON.stringify(catalog) + "\n")
  const env = { CODEX_HOME: codexHome, CODEX_LOCAL_BIN_DIR: path.join(home, "lbin"), SystemRoot: process.env.SystemRoot, PATHEXT: process.env.PATHEXT, NODE_OPTIONS: "--import=" + pathToFileURL(preload).href, PATH: bin }
  return { log, catalog, ctx: { platform: process.platform, home, env, freshWhich: async () => null } }
}

test("lazycodex install has opencodex write its missing catalog before codex runs", async (t) => {
  const L = await import("../../src/lifecycle.mjs")
  const { adapters } = await import("../../adapters/lazycodex/adapter.mjs")
  const w = world(t, { withOcx: true })
  await L.applyOperation(adapters[0], "install", w.ctx, { version: "5.1.59" })
  assert.ok(existsSync(w.catalog), "catalog not written")
  const runs = readFileSync(w.log, "utf8").trim().split("\n")
  assert.match(runs[0], /^ocx sync --local-only/, runs.join(" | "))
  assert.ok(runs.slice(1).some((r) => r.startsWith("codex plugin marketplace add")), runs.join(" | "))
})

test("lazycodex install without opencodex names it and starts nothing", async (t) => {
  const L = await import("../../src/lifecycle.mjs")
  const { adapters } = await import("../../adapters/lazycodex/adapter.mjs")
  const w = world(t, { withOcx: false })
  const r = await L.applyOperation(adapters[0], "install", w.ctx, { version: "5.1.59" })
  assert.equal(r.status, "failed")
  assert.match(r.summary, /opencodex/)
  assert.equal(existsSync(w.log), false, "something started")
})
