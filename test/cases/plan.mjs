// Task 8's planner as a repeatable case. Two separate driver processes compile the same desired
// state against observations that differ only in time and process id, in a different order, and
// their plan bytes must match. Failure compiles a dependency cycle, a download with no digest and
// two actions wanting one file differently; each must be refused before anything could run.
import path from "node:path"
import { pathToFileURL } from "node:url"
import { ROOT } from "../helpers/harness.mjs"

export const name = "plan"
export const tier = "F"

const DRIVER = [
  "const [mod, variant, seed] = process.argv.slice(1)",
  "const { compilePlan } = await import(mod + 'planner.mjs')",
  "const { loadSupport } = await import(mod + 'inventory.mjs')",
  "const sha = (c) => c.repeat(64)",
  "let desired = [",
  "  { id: 'node', adapterId: 'node', operation: 'install', inputs: { version: '22.11.0', download: { url: 'https://example.invalid/n.zip', sha256: sha('1') } }, writes: ['package:node'] },",
  "  { id: 'codex', adapterId: 'codex', operation: 'install', inputs: { version: '0.166.0' }, writes: ['package:codex'], reads: ['package:node'] },",
  "  { id: 'cfg', adapterId: 'codex', operation: 'configure', inputs: { model: 'm' }, writes: ['config:codex/config.toml'], after: ['codex'] },",
  "]",
  "if (seed === '2') desired = desired.reverse()",
  "const observed = { 'package:node': { digest: sha('a'), observedAt: new Date().toISOString(), pid: process.pid }, 'config:codex/config.toml': { digest: sha('c'), pid: process.pid } }",
  "const attempt = (d) => { try { const r = compilePlan({ profileRevision: null, platform: { os: 'linux', arch: 'x64' }, desired: d, observed, support: loadSupport() }); return { ok: true, digest: r.digest, bytes: r.bytes.length, order: r.plan.actions.map((a) => a.action.adapterId + ':' + a.action.operation) } } catch (e) { return { ok: false, code: e.code, exitCode: e.exitCode } } }",
  "const out = { base: attempt(desired) }",
  "if (variant === 'failure') {",
  "  out.cycle = attempt(desired.map((d) => d.id === 'node' ? { ...d, after: ['cfg'] } : d))",
  "  out.digest = attempt(desired.map((d) => d.id === 'node' ? { ...d, inputs: { ...d.inputs, download: { url: d.inputs.download.url } } } : d))",
  "  out.conflict = attempt([...desired, { id: 'cfg2', adapterId: 'codex', operation: 'configure', inputs: { model: 'other' }, writes: ['config:codex/config.toml'] }])",
  "}",
  "console.log(JSON.stringify(out))",
].join("\n")

async function drive(ctx, variant, seed) {
  const mod = pathToFileURL(path.join(ROOT, "src") + path.sep).href
  const r = await ctx.run(process.execPath, ["--input-type=module", "-e", DRIVER, mod, variant, seed], { env: ctx.env(), timeoutMs: 60_000 })
  return JSON.parse(r.stdout.toString())
}

export async function happy(ctx) {
  const one = await drive(ctx, "happy", "1")
  const two = await drive(ctx, "happy", "2")
  ctx.check("plans-compile", one.base.ok && two.base.ok, { one: one.base, two: two.base })
  ctx.check("plan-bytes-identical", one.base.digest === two.base.digest && one.base.bytes === two.base.bytes, { one: one.base.digest, two: two.base.digest })
  ctx.check("dependencies-ordered", JSON.stringify(one.base.order) === JSON.stringify(["node:install", "codex:install", "codex:configure"]), one.base.order)
}

export async function failure(ctx) {
  const out = await drive(ctx, "failure", "1")
  ctx.check("base-compiles", out.base.ok, out.base)
  ctx.check("cycle-compiles", out.cycle.ok, out.cycle)
  ctx.check("missing-digest-compiles", out.digest.ok, out.digest)
  ctx.check("conflict-compiles", out.conflict.ok, out.conflict)
  ctx.check("refusals-named", out.cycle.code === "cycle" && out.digest.code === "missing-digest" && out.conflict.code === "conflicting-desired" && [out.cycle, out.digest, out.conflict].every((x) => x.exitCode === 2), out)
  ctx.expectFail(["cycle-compiles", "missing-digest-compiles", "conflict-compiles"])
}
