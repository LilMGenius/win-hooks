// The adapters' former empty catch blocks: a file that is missing still reads as absent, but one
// that exists and cannot be read or parsed is an error with its cause, never a silent "off".
import assert from "node:assert/strict"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import os from "node:os"
import path from "node:path"
import { test } from "node:test"

const scratch = (t) => { const d = mkdtempSync(path.join(os.tmpdir(), "agenv-catch-")); t.after(() => rmSync(d, { recursive: true, force: true })); return d }

test("win-hooks activation: missing settings are off, unreadable or broken ones are errors", async (t) => {
  const { activation } = await import("../../adapters/win-hooks/adapter.mjs")
  const home = scratch(t)
  const env = { CLAUDE_CONFIG_DIR: path.join(home, ".claude"), CODEX_HOME: path.join(home, ".codex") }
  assert.deepEqual(activation({ home, env }), { claude: false, codex: false })
  mkdirSync(path.join(home, ".claude", "settings.json"), { recursive: true })
  assert.throws(() => activation({ home, env }), { code: "EISDIR" })
  rmSync(path.join(home, ".claude"), { recursive: true })
  mkdirSync(path.join(home, ".claude"))
  writeFileSync(path.join(home, ".claude", "settings.json"), "{ not json")
  assert.throws(() => activation({ home, env }), SyntaxError)
  writeFileSync(path.join(home, ".claude", "settings.json"), "{}")
  mkdirSync(path.join(home, ".codex", "config.toml"), { recursive: true })
  assert.throws(() => activation({ home, env }), { code: "EISDIR" })
})

test("claude-code auth status: an answer that is not JSON is reported with its parse error", async (t) => {
  const { authStatus } = await import("../../adapters/claude-code/adapter.mjs")
  const dir = scratch(t)
  const script = path.join(dir, "fake.mjs")
  writeFileSync(script, "process.stdout.write('Signed in, probably'); process.exit(0)\n")
  const r = await authStatus({ env: { ...process.env, NODE_OPTIONS: "--import=" + new URL("file:///" + script.replaceAll("\\", "/")).href } }, process.execPath)
  assert.equal(r.status, "failed")
  assert.match(r.reason, /not JSON/, r.reason)
})
