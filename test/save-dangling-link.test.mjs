// A data root entry that is a dangling link is refused with its cause, never replaced by a file.
import assert from "node:assert/strict"
import { lstatSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import os from "node:os"
import path from "node:path"
import { test } from "node:test"
import { commitSave, prepareSave } from "../src/save.mjs"

const scratch = (t) => { const d = mkdtempSync(path.join(os.tmpdir(), "agenv-catches-")); t.after(() => rmSync(d, { recursive: true, force: true })); return d }

test("save: a data root entry that is a dangling link is refused with its cause, never replaced by a file", async (t) => {
  const root = scratch(t)
  const home = path.join(root, "home")
  const data = path.join(root, "data")
  mkdirSync(path.join(home, ".tool"), { recursive: true })
  mkdirSync(path.join(data, "configs", "tool"), { recursive: true })
  writeFileSync(path.join(home, ".tool", "settings.json"), '{"a":1}')
  const link = path.join(data, "configs", "tool", "settings.json")
  try { symlinkSync(path.join(root, "elsewhere", "settings.json"), link, "file") } catch (e) { if (e.code === "EPERM") return t.skip("this account cannot create symbolic links"); throw e }
  const profile = { files: [{ repo: "configs/tool/settings.json", live: "{HOME}/.tool/settings.json" }], dirs: [] }
  writeFileSync(path.join(data, "manifest.json"), JSON.stringify(profile))
  await assert.rejects(async () => {
    const p = await prepareSave({ dataRoot: data, profile, home, platform: process.platform })
    commitSave(p, { approval: p.preview.digest })
  }, { code: "ENOENT" })
  assert.equal(lstatSync(link).isSymbolicLink(), true, "the link was replaced")
})
