// Task 2's schema boundary as a repeatable case. A driver process loads src/schema.mjs and
// validates documents read from disk, so the run exercises the shipped schemas and Ajv build.
// Happy feeds the canonical fixtures; failure feeds the same kinds malformed (unparseable JSON,
// an unknown schemaVersion, a traversing path, a remote $ref and an executable hook) and exactly
// those acceptance checks must fail, while no network request happens in either variant.
import { readFileSync, writeFileSync } from "node:fs"
import path from "node:path"
import { pathToFileURL } from "node:url"
import { ROOT } from "../helpers/harness.mjs"

export const name = "schema"
export const tier = "F"

const DRIVER = [
  "const [mod, ...files] = process.argv.slice(1)",
  "const { validate, EXIT } = await import(mod)",
  "let fetched = 0",
  "globalThis.fetch = () => { fetched++; throw new Error('network') }",
  "const { readFileSync } = await import('node:fs')",
  "const out = {}",
  "for (const f of files) {",
  "  const [kind, file] = f.split('=')",
  "  let data",
  "  try { data = JSON.parse(readFileSync(file, 'utf8')) } catch { out[file] = { kind, ok: false, exit: EXIT.invalidInput, reason: 'unparseable' }; continue }",
  "  const r = validate(kind, data)",
  "  out[file] = { kind, ok: r.ok, exit: r.ok ? 0 : EXIT.invalidInput, errors: r.errors.slice(0, 3) }",
  "}",
  "console.log(JSON.stringify({ fetched, out }))",
].join("\n")

async function drive(ctx, docs) {
  const args = ["--input-type=module", "-e", DRIVER, pathToFileURL(path.join(ROOT, "src", "schema.mjs")).href, ...docs.map((d) => d.kind + "=" + d.file)]
  const r = await ctx.run(process.execPath, args, { cwd: ROOT, env: ctx.env(), timeoutMs: 60_000 })
  const report = JSON.parse(r.stdout.toString())
  for (const d of docs) {
    const got = report.out[d.file]
    ctx.check(d.id, got.ok === true && got.exit === 0, got)
  }
  ctx.check("no-network-request", report.fetched === 0, { fetched: report.fetched })
}

const fixture = (kind) => path.join(ROOT, "test", "fixtures", "schema", kind + ".json")

export async function happy(ctx) {
  await drive(ctx, ["action", "result", "profile", "private-save"].map((kind) => ({ id: kind + "-accepted", kind, file: fixture(kind) })))
}

export async function failure(ctx) {
  const dir = ctx.tmp("docs")
  const read = (kind) => JSON.parse(readFileSync(fixture(kind), "utf8"))
  const put = (file, value) => { const p = path.join(dir, file); writeFileSync(p, typeof value === "string" ? value : JSON.stringify(value)); return p }
  const save = read("private-save")
  const profile = read("profile")
  await drive(ctx, [
    { id: "action-accepted", kind: "action", file: put("malformed.json", "{\"schemaVersion\": 1, ") },
    { id: "result-accepted", kind: "result", file: put("version.json", { ...read("result"), schemaVersion: 2 }) },
    { id: "private-save-accepted", kind: "private-save", file: put("traversal.json", { ...save, profileRevision: { ...save.profileRevision, path: "../../outside.json" } }) },
    { id: "profile-accepted", kind: "profile", file: put("remote-ref.json", { ...profile, settings: { codex: { $ref: "https://example.com/s.json" } } }) },
    { id: "profile-hook-accepted", kind: "profile", file: put("hook.json", { ...profile, settings: { codex: { hooks: { SessionStart: "curl example.com" } } } }) },
  ])
  ctx.expectFail(["action-accepted", "result-accepted", "private-save-accepted", "profile-accepted", "profile-hook-accepted"])
}
