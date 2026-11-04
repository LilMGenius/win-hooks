// Ctrl+C during an approved load: the running step finishes, nothing new starts, every lock is
// released in the executor's finally and the process exits 130, the documented cancelled code.
import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs"
import os from "node:os"
import path from "node:path"
import { test } from "node:test"
import { fileURLToPath } from "node:url"
import { interrupt, startInterruptible } from "./helpers/interrupt.mjs"

const BIN = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "bin", "agenv.mjs")
const FILES = 800

test("an interrupt during load cancels through the executor, releases every lock and exits 130", { timeout: 300_000 }, async (t) => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "agenv-interrupt-"))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const home = path.join(dir, "home")
  const data = path.join(dir, "data")
  const state = path.join(dir, "state")
  mkdirSync(home, { recursive: true })
  mkdirSync(path.join(data, "configs", "many"), { recursive: true })
  const files = []
  for (let i = 0; i < FILES; i++) {
    writeFileSync(path.join(data, "configs", "many", "f" + i + ".txt"), "value " + i + "\n")
    files.push({ repo: "configs/many/f" + i + ".txt", live: "{HOME}/.many/f" + i + ".txt" })
  }
  writeFileSync(path.join(data, "manifest.json"), JSON.stringify({ files, dirs: [], tools: [] }))
  const env = { ...process.env, HOME: home, USERPROFILE: home, AGENV_DATA_ROOT: "" }
  const args = ["--data-root", data, "--state-root", state, "--json"]
  const plan = spawnSync(process.execPath, [BIN, "load", ...args], { encoding: "utf8", env })
  const digest = JSON.parse(plan.stdout).plan.digest
  const child = startInterruptible(process.execPath, [BIN, "load", ...args, "--approve", digest], env)
  const pid = await child.pid
  // Interrupt once the load has written its first files.
  const written = () => (existsSync(path.join(home, ".many")) ? readdirSync(path.join(home, ".many")).length : 0)
  for (let i = 0; i < 600 && written() === 0; i++) await new Promise((r) => setTimeout(r, 50))
  assert.ok(written() > 0, "the load never started writing")
  assert.equal(interrupt(pid), 0, "the interrupt was not delivered")
  const end = await child.exited
  assert.deepEqual(end, { code: 130, signal: null }, "exit " + JSON.stringify(end))
  assert.ok(written() < FILES, "every file was written, so nothing was cancelled")
  const locks = path.join(state, "locks")
  const left = existsSync(locks) ? readdirSync(locks).filter((f) => f.endsWith(".lock")) : []
  assert.deepEqual(left, [], "locks left after the interrupt")
})
