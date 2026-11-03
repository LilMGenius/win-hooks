// Fixture cases for the runner's own tests: one honest case and one planted defect each. They are
// written into a temporary cases directory, never registered in test/cases/.
import { mkdirSync, writeFileSync } from "node:fs"
import path from "node:path"

const head = (name, body) => [
  'import { createHash } from "node:crypto"',
  'export const name = ' + JSON.stringify(name),
  'export const tier = "F"',
  'const node = process.execPath',
  'const sha = (s) => createHash("sha256").update(s).digest("hex")',
  body,
  'export const failure = happy',
].join("\n")

export const FIXTURES = {
  good: head("good", 'export async function happy(ctx) { const r = await ctx.run(node, ["-e", "process.stdout.write(\'ok\')"]); ctx.check("output", r.stdout.toString() === "ok" && r.record.stdout.sha256 === sha("ok")) }'),
  nonzero: head("nonzero", 'export async function happy(ctx) { const r = await ctx.run(node, ["-e", "process.exit(3)"]); ctx.check("ran", true) }'),
  killed: head("killed", 'export async function happy(ctx) { await ctx.run(node, ["-e", "setTimeout(() => {}, 60000)"], { timeoutMs: 1000 }); ctx.check("ran", true) }'),
  digest: head("digest", 'export async function happy(ctx) { const r = await ctx.run(node, ["-e", "process.stdout.write(\'ko\')"]); ctx.check("output-digest", r.record.stdout.sha256 === sha("ok")) }'),
  empty: head("empty", 'export async function happy(ctx) { }'),
  throws: head("throws", 'export async function happy(ctx) { await ctx.run(node, ["-e", "0"]); throw new Error("assertion failed") }'),
}

export function writeCases(dir, names) {
  mkdirSync(dir, { recursive: true })
  for (const n of names) writeFileSync(path.join(dir, n + ".mjs"), FIXTURES[n] + "\n")
  return dir
}
