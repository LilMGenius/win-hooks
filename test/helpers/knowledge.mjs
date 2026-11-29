// Plan tasks 5 and 6 built a claims registry and a review-queue tool in the company ontology, a
// closed repository this one never names. These helpers run that tool read-only from the checkout a
// caller passes as --param ontology=<path>, against registries written to a temp folder, and check
// that the checkout's HEAD, porcelain and staged diff are the same afterwards. Owner and evidence
// references are taken from the checkout's own registry, so no path inside it is written here.
import { existsSync, readFileSync, writeFileSync } from "node:fs"
import path from "node:path"

export const TOOL = ["tools", "knowledge-status.mjs"]
// Where the checkout keeps its claims registry, relative to it: --param registry=<path>, docs/claims.json when not given.
export const registryOf = (ctx) => (ctx.params.registry ?? "docs/claims.json").split("/")
export const NOW = "2026-01-01T00:00:00Z"

export function ontology(ctx) {
  const root = ctx.params.ontology && path.resolve(ctx.params.ontology)
  if (!root || !existsSync(path.join(root, ...TOOL)) || !existsSync(path.join(root, ...registryOf(ctx)))) {
    ctx.inconclusive("needs --param ontology=<checkout holding the claims registry and the knowledge-status tool> and, when the registry is not docs/claims.json, --param registry=<its path in that checkout>")
    return null
  }
  const claims = JSON.parse(readFileSync(path.join(root, ...registryOf(ctx)), "utf8")).claims
  const ref = claims.find((c) => typeof c.owner === "string" && c.owner.includes("#"))
  return { root, claims, owner: ref.owner, evidence: ref.evidence }
}

// HEAD, porcelain and staged diff, so a run can prove it changed nothing in the checkout.
export async function snapshot(ctx, root) {
  const g = async (...a) => (await ctx.run("git", ["-C", root, ...a], { expectExit: "any" })).stdout.toString()
  return { head: (await g("rev-parse", "HEAD")).trim(), porcelain: await g("status", "--porcelain"), staged: await g("diff", "--cached", "--stat") }
}

export function claim(o, id, lastVerifiedAt, extra = {}) {
  return { id, kind: "status", owner: o.owner, evidence: o.evidence, sourceEventAt: null, lastVerifiedAt, reviewIntervalDays: 30, responsibleRole: "operations", ...extra }
}

// Runs the tool on a registry (a file path, or claims written to a temp registry) at a fixed clock.
export async function status(ctx, o, registry, { now = NOW } = {}) {
  let file = registry
  if (Array.isArray(registry)) { file = path.join(ctx.tmp("registry"), "claims.json"); writeFileSync(file, JSON.stringify({ claims: registry })) }
  const env = { ...ctx.env(), ...(now ? { KNOWLEDGE_STATUS_NOW: now } : {}) }
  if (!now) delete env.KNOWLEDGE_STATUS_NOW
  const r = await ctx.run(process.execPath, [path.join(o.root, ...TOOL), "--json", "--registry", file], { cwd: o.root, env, expectExit: "any" })
  const stdout = r.stdout.toString("utf8")
  let rows = null
  try { rows = JSON.parse(stdout) } catch {}
  return { exit: r.record.exit, stdout, stderr: r.stderr.toString("utf8").trim(), rows }
}

