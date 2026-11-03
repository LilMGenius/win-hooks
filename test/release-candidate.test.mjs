import assert from "node:assert/strict"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import os from "node:os"
import path from "node:path"
import { after, test } from "node:test"
import { sumsText, verifyCandidate } from "../scripts/release-candidate.mjs"

const root = mkdtempSync(path.join(os.tmpdir(), "agenv-rc-"))
after(() => rmSync(root, { recursive: true, force: true }))
let n = 0
function candidate() {
  const dir = path.join(root, "rc" + n++)
  mkdirSync(path.join(dir, "win-x64"), { recursive: true })
  writeFileSync(path.join(dir, "win-x64", "agenv.exe"), "binary")
  writeFileSync(path.join(dir, "THIRD-PARTY-NOTICES.txt"), "notices")
  return { dir }
}
const write = (dir, files) => { writeFileSync(path.join(dir, "SHA256SUMS"), sumsText(files)); writeFileSync(path.join(dir, "manifest.json"), JSON.stringify({ schema: "agenv-release-candidate/1", artifacts: files })) }

test("an intact candidate verifies, and every file it holds is listed", async () => {
  const { createHash } = await import("node:crypto")
  const { dir } = candidate()
  const files = ["win-x64/agenv.exe", "THIRD-PARTY-NOTICES.txt"].map((f) => ({ file: f, sha256: createHash("sha256").update(f.endsWith(".exe") ? "binary" : "notices").digest("hex") }))
  write(dir, files)
  assert.deepEqual(verifyCandidate(dir).problems, [])
})

test("a changed, missing or unlisted file fails verification, and SHA256SUMS must agree with the manifest", async () => {
  const { createHash } = await import("node:crypto")
  const h = (s) => createHash("sha256").update(s).digest("hex")
  const good = [{ file: "win-x64/agenv.exe", sha256: h("binary") }, { file: "THIRD-PARTY-NOTICES.txt", sha256: h("notices") }]
  const a = candidate(); write(a.dir, good); writeFileSync(path.join(a.dir, "win-x64", "agenv.exe"), "binarX")
  assert.match(verifyCandidate(a.dir).problems.join(), /win-x64\/agenv\.exe: sha256/)
  const b = candidate(); write(b.dir, good); rmSync(path.join(b.dir, "THIRD-PARTY-NOTICES.txt"))
  assert.match(verifyCandidate(b.dir).problems.join(), /THIRD-PARTY-NOTICES\.txt: missing/)
  const c = candidate(); write(c.dir, good); writeFileSync(path.join(c.dir, "extra.bin"), "x")
  assert.match(verifyCandidate(c.dir).problems.join(), /extra\.bin: not listed/)
  const d = candidate(); write(d.dir, good); writeFileSync(path.join(d.dir, "SHA256SUMS"), sumsText([good[0]]))
  assert.match(verifyCandidate(d.dir).problems.join(), /SHA256SUMS and manifest\.json disagree/)
})
