import assert from "node:assert/strict"
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs"
import os from "node:os"
import path from "node:path"
import { after, test } from "node:test"
import { applyPlan, planPosixPath, BLOCK_BEGIN } from "../src/platform/posix-path.mjs"

const root = mkdtempSync(path.join(os.tmpdir(), "agenv-posix-"))
after(() => rmSync(root, { recursive: true, force: true }))
let n = 0
const home = () => { const h = path.join(root, "h" + n++); mkdirSync(h); return h }
const dir = (h) => path.join(h, ".local", "bin")
const byFile = (plan, h) => Object.fromEntries(plan.actions.map((a) => [path.relative(h, a.file).replaceAll("\\", "/"), a]))

test("linux plans a login-shell block and a systemd environment.d file, never the other branch", () => {
  const h = home()
  writeFileSync(path.join(h, ".profile"), "# ubuntu default\n")
  const plan = planPosixPath({ platform: "linux", home: h, dir: dir(h), shell: "/bin/bash" })
  const files = byFile(plan, h)
  assert.deepEqual(Object.keys(files).sort(), [".config/environment.d/995-agenv-path.conf", ".profile"])
  assert.match(files[".config/environment.d/995-agenv-path.conf"].content, /^PATH=.*\$\{PATH\}$/m)
  assert.equal(plan.status, "planned")
})

test("an existing ~/.bash_profile is the one bash login file edited, never shadowed by a new one", () => {
  const h = home()
  writeFileSync(path.join(h, ".bash_profile"), "export X=1\n")
  writeFileSync(path.join(h, ".profile"), "export Y=1\n")
  const files = byFile(planPosixPath({ platform: "darwin", home: h, dir: dir(h), shell: "/bin/bash" }), h)
  assert.ok(files[".bash_profile"])
  assert.equal(files[".profile"], undefined)
})

test("macOS with only ~/.profile edits it instead of creating ~/.bash_profile, and plans a LaunchAgent", () => {
  const h = home()
  writeFileSync(path.join(h, ".profile"), "export Y=1\n")
  const files = byFile(planPosixPath({ platform: "darwin", home: h, dir: dir(h), shell: "/bin/zsh" }), h)
  assert.ok(files[".profile"])
  assert.ok(files[".zprofile"])
  assert.equal(files[".bash_profile"], undefined)
  assert.match(files["Library/LaunchAgents/agenv-path.plist"].content, /<string>agenv-path<\/string>/)
})

test("a block already present beyond the first 8 KiB is found, so a second apply changes nothing", () => {
  const h = home()
  const big = "# filler\n".repeat(1200)
  writeFileSync(path.join(h, ".profile"), big)
  applyPlan(planPosixPath({ platform: "linux", home: h, dir: dir(h), shell: "/bin/bash" }))
  const once = readFileSync(path.join(h, ".profile"), "utf8")
  assert.ok(once.indexOf(BLOCK_BEGIN) > 8192)
  const again = planPosixPath({ platform: "linux", home: h, dir: dir(h), shell: "/bin/bash" })
  assert.equal(again.actions.length, 0)
  assert.equal(again.status, "satisfied")
})

test("an unreadable source is a named failure while the others are still planned", { skip: process.platform === "win32" || process.getuid?.() === 0 }, () => {
  const h = home()
  writeFileSync(path.join(h, ".profile"), "x\n")
  chmodSync(path.join(h, ".profile"), 0)
  const plan = planPosixPath({ platform: "linux", home: h, dir: dir(h), shell: "/bin/bash" })
  chmodSync(path.join(h, ".profile"), 0o644)
  assert.equal(plan.status, "failed")
  assert.equal(plan.failures[0].file, path.join(h, ".profile"))
  assert.ok(byFile(plan, h)[".config/environment.d/995-agenv-path.conf"])
})

test("directories agenv creates in a fresh home are private even under umask 0002, and existing ones keep their mode", { skip: process.platform === "win32" && "POSIX modes" }, () => {
  const h = home()
  mkdirSync(path.join(h, ".local"))
  chmodSync(path.join(h, ".local"), 0o755)
  const previous = process.umask(0o002)
  try { applyPlan(planPosixPath({ platform: "linux", home: h, dir: dir(h), shell: "/bin/bash" })) } finally { process.umask(previous) }
  const mode = (rel) => statSync(path.join(h, rel)).mode & 0o777
  assert.equal(mode(".config"), 0o700)
  assert.equal(mode(".config/environment.d"), 0o700)
  assert.equal(mode(".local"), 0o755)
})
