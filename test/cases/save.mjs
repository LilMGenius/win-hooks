// Task 11's save as a repeatable case. A driver process prepares and commits a save from a
// disposable home into a disposable data root; the payload bytes are read back and must equal
// the live files with the home path tokenized. Failure rewrites one file before every read the
// save makes of it, as a busy writer landing between reads would, and plants a canary in another:
// the save must be blocked, the data root left as it was, and the canary file left with its
// original identity. The writer runs inside the driver's file reads, because a separate writer
// process was descheduled for whole captures on Linux runners and let the save see stable bytes.
import { createHash } from "node:crypto"
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs"
import path from "node:path"
import { pathToFileURL } from "node:url"
import { ROOT } from "../helpers/harness.mjs"

export const name = "save"
export const tier = "F"

const DRIVER = [
  "const [mod, home, dataRoot, changing] = process.argv.slice(1)",
  "const { prepareSave, commitSave } = await import(mod + 'save.mjs')",
  "const fs = await import('node:fs'); const path = await import('node:path')",
  "const profile = JSON.parse(fs.readFileSync(path.join(dataRoot, 'manifest.json'), 'utf8'))",
  "let n = 0",
  "const io = changing ? { statSync: fs.statSync, readFileSync: (f, ...rest) => { if (f === changing) fs.writeFileSync(f, JSON.stringify({ n: n++ })); return fs.readFileSync(f, ...rest) } } : undefined",
  "const p = await prepareSave({ dataRoot, profile, home, retries: 2, io })",
  "let committed = null",
  "if (!p.preview.blocked) committed = commitSave(p, { approval: p.preview.digest })",
  "console.log(JSON.stringify({ status: p.status, blocked: p.preview.blocked, conflicts: p.preview.conflicts, failures: p.preview.failures, refused: p.preview.refused, committed }))",
].join("\n")

const sha = (f) => (existsSync(f) ? createHash("sha256").update(readFileSync(f)).digest("hex") : null)

function setup(ctx, { canary }) {
  const home = ctx.tmp("home")
  const dataRoot = path.join(ctx.tmp("data"), ".agenv")
  mkdirSync(path.join(home, ".tool"), { recursive: true })
  mkdirSync(dataRoot, { recursive: true })
  writeFileSync(path.join(home, ".tool", "settings.json"), JSON.stringify({ cache: path.join(home, ".tool", "cache") }))
  writeFileSync(path.join(home, ".tool", "keys.json"), canary ? '{"note":"AGENV_CANARY_' + 'K3J4H5G6"}' : '{"note":"plain"}')
  writeFileSync(path.join(dataRoot, "manifest.json"), JSON.stringify({ files: [{ repo: "configs/tool/settings.json", live: "{HOME}/.tool/settings.json", rewritePaths: true }, { repo: "configs/tool/keys.json", live: "{HOME}/.tool/keys.json" }], dirs: [] }))
  return { home, dataRoot }
}

async function drive(ctx, home, dataRoot, changing) {
  const mod = pathToFileURL(path.join(ROOT, "src") + path.sep).href
  const r = await ctx.run(process.execPath, ["--input-type=module", "-e", DRIVER, mod, home, dataRoot, ...(changing ? [changing] : [])], { env: ctx.env(), timeoutMs: 60_000 })
  return JSON.parse(r.stdout.toString().trim().split("\n").pop())
}

export async function happy(ctx) {
  const { home, dataRoot } = setup(ctx, { canary: false })
  const out = await drive(ctx, home, dataRoot)
  ctx.check("save-committed", out.committed?.status === "changed", out)
  const saved = readFileSync(path.join(dataRoot, "configs", "tool", "settings.json"), "utf8")
  ctx.check("payload-tokenized", !saved.includes(home) && saved.includes("{{HOME"), null)
  ctx.check("payload-matches-live", readFileSync(path.join(dataRoot, "configs", "tool", "keys.json"), "utf8") === readFileSync(path.join(home, ".tool", "keys.json"), "utf8"), null)
}

export async function failure(ctx) {
  const { home, dataRoot } = setup(ctx, { canary: true })
  const keys = path.join(home, ".tool", "keys.json")
  const identity = { sha: sha(keys), mtime: statSync(keys).mtimeMs }
  const out = await drive(ctx, home, dataRoot, path.join(home, ".tool", "settings.json"))
  ctx.check("save-committed", out.committed !== null, out)
  ctx.check("changing-file-captured", ![...out.conflicts, ...out.failures].some((c) => c.repo === "configs/tool/settings.json"), { conflicts: out.conflicts, failures: out.failures })
  ctx.check("canary-file-captured", !out.refused.some((r) => r.repo === "configs/tool/keys.json"), out.refused)
  ctx.check("data-root-untouched", !existsSync(path.join(dataRoot, "configs")), null)
  ctx.check("live-identity-kept", sha(keys) === identity.sha && statSync(keys).mtimeMs === identity.mtime, null)
  ctx.expectFail(["save-committed", "changing-file-captured", "canary-file-captured"])
}
