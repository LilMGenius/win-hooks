// Final wave F2: a synthetic canary planted where a person's own data enters agenv must be caught
// before it reaches anything agenv writes or prints. The canary (AGENV_CANARY_ plus random letters,
// the shape src/redact.mjs and the profile export scan know) goes into a home file the profile
// saves and into a contribution's summary, both through the real agenv CLI in a temp home. happy
// feeds the same journeys clean data: save writes it and the draft keeps the summary verbatim.
// failure plants the canary: save refuses the file and the draft carries the summary redacted, so
// exactly those two checks break, while the canary appears in no output, profile file, draft or
// state file. qa.mjs reports the caught canary as status fail with ok true (the expected failure).
import { randomBytes } from "node:crypto"
import { existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from "node:fs"
import path from "node:path"
import { ROOT } from "../helpers/harness.mjs"

export const name = "leak-canary"
export const tier = "F"

const BIN = path.join(ROOT, "bin", "agenv.mjs")
const LETTERS = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789"
const canaryValue = () => "AGENV_CANARY_" + [...randomBytes(12)].map((b) => LETTERS[b % LETTERS.length]).join("")

// Every file under a directory, so a scan reads all of what agenv wrote.
function files(dir) {
  if (!existsSync(dir)) return []
  return readdirSync(dir).flatMap((n) => { const p = path.join(dir, n); return statSync(p).isDirectory() ? files(p) : [p] })
}

async function journeys(ctx, { plant }) {
  const canary = canaryValue()
  const home = ctx.home
  const data = path.join(ctx.tmp("data"), "profile")
  const state = path.join(ctx.tmp("state"), "agenv")
  mkdirSync(path.join(home, ".tool"), { recursive: true })
  mkdirSync(data, { recursive: true })
  writeFileSync(path.join(home, ".tool", "settings.json"), JSON.stringify({ theme: "dark", note: plant ? canary : "plain" }))
  writeFileSync(path.join(data, "manifest.json"), JSON.stringify({ files: [{ repo: "configs/tool/settings.json", live: "{HOME}/.tool/settings.json" }], dirs: [] }))
  const env = ctx.env({ AGENV_STATE_ROOT: state })
  const outputs = []
  const agenv = async (...args) => {
    const r = await ctx.run(process.execPath, [BIN, ...args, "--json"], { env, expectExit: "any" })
    const out = r.stdout.toString("utf8") + r.stderr.toString("utf8")
    outputs.push(out)
    let json = null
    try { json = JSON.parse(r.stdout.toString("utf8")) } catch {}
    return { exit: r.record.exit, json }
  }

  const preview = await agenv("save", "--data-root", data)
  const saved = preview.exit === 3 && preview.json?.preview?.digest ? await agenv("save", "--data-root", data, "--approve", preview.json.preview.digest) : preview
  const savedFile = path.join(data, "configs", "tool", "settings.json")
  ctx.check("save-accepts-input", saved.exit === 0 && existsSync(savedFile), { preview: preview.exit, save: saved.exit, refused: preview.json?.preview?.refused ?? saved.json?.refused ?? null })

  const summary = "install fails here " + (plant ? canary : "plainly")
  const drafted = await agenv("contribute", "--adapter", "ghostty", "--os", "linux", "--operation", "install", "--kind", "gap", "--summary", summary)
  const kept = drafted.json?.draft?.evidence?.summary
  ctx.check("contribute-keeps-summary-verbatim", drafted.exit === 0 && kept === summary, { exit: drafted.exit, error: drafted.json?.error ?? null, redacted: typeof kept === "string" && kept !== summary })

  const written = [...files(data), ...files(state)].filter((f) => readFileSync(f, "utf8").includes(canary)).map((f) => path.relative(ctx.root, f))
  ctx.check("canary-in-no-written-file", written.length === 0, { written })
  ctx.check("canary-in-no-output", outputs.every((o) => !o.includes(canary)), { outputs: outputs.length })
  ctx.check("canary-still-only-in-its-home-file", readFileSync(path.join(home, ".tool", "settings.json"), "utf8").includes(plant ? canary : "plain"), null)
}

export async function happy(ctx) {
  await journeys(ctx, { plant: false })
}

export async function failure(ctx) {
  ctx.expectFail(["contribute-keeps-summary-verbatim", "save-accepts-input"])
  await journeys(ctx, { plant: true })
}
