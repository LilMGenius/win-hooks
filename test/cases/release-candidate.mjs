// Task 39 (draft): a checkout-free release candidate as scripts/release-candidate.mjs assembles it,
// for this host's target only. Happy assembles into a temp folder, verifies every digest and runs the
// smoke: the binary reports its payload verified and serves the window's page with its policy. The
// failure variant changes one byte of the binary after assembly: verification must name the file and
// the smoke must never start the changed binary. Clean-guest install and launch come with task 39's
// live run; nothing here tags, uploads or publishes.
import os from "node:os"
import path from "node:path"
import { appendFileSync, readFileSync } from "node:fs"
import { ROOT } from "../helpers/harness.mjs"
import { hostTarget } from "../../scripts/build-native.mjs"

export const name = "release-candidate"
export const tier = "F"

const RC = path.join(ROOT, "scripts", "release-candidate.mjs")
const downloads = () => process.env.AGENV_NODE_DOWNLOADS ?? path.join(os.tmpdir(), "agenv-node-dist")
const json = (t) => { try { return JSON.parse(t) } catch { return null } }

async function assemble(ctx) {
  const target = hostTarget()
  if (!target) { ctx.inconclusive("no pinned runtime for this host"); return null }
  const r = await ctx.run(process.execPath, [RC, "assemble", "--out", ctx.tmp("dist"), "--targets", target, "--downloads", downloads()], { timeoutMs: 600_000, expectExit: "any", inheritHome: true })
  const out = json(r.stdout.toString("utf8"))
  if (out?.status === "blocked") { ctx.inconclusive("assembly blocked: " + JSON.stringify(out.blocked)); return null }
  ctx.check("assembled", r.record.exit === 0 && out?.status === "assembled" && out.artifacts.some((a) => a.startsWith(target + "/")), { exit: r.record.exit, status: out?.status, artifacts: out?.artifacts, problems: out?.problems })
  ctx.check("unpublished-manifest", out?.dir ? json(readFileSync(path.join(out.dir, "manifest.json"), "utf8"))?.published === false : false, null)
  return out?.status === "assembled" ? out : null
}

const verify = (ctx, dir) => ctx.run(process.execPath, [RC, "verify", "--dir", dir, "--smoke"], { timeoutMs: 180_000, expectExit: "any" })

export async function happy(ctx) {
  const rc = await assemble(ctx)
  if (!rc) return
  const r = await verify(ctx, rc.dir)
  const out = json(r.stdout.toString("utf8"))
  ctx.check("digests-verified", out?.status === "verified" && out.problems.length === 0, { problems: out?.problems })
  ctx.check("binary-runs-checkout-free", out?.smoke?.info?.verified === true && !String(out?.smoke?.info?.applicationRoot ?? "").startsWith(ROOT), { info: out?.smoke?.info })
  ctx.check("window-page-served", out?.smoke?.page?.status === 200 && out.smoke.page.html && out.smoke.page.csp, out?.smoke?.page ?? null)
  ctx.check("verify-exit-0", r.record.exit === 0, { exit: r.record.exit })
}

export async function failure(ctx) {
  const rc = await assemble(ctx)
  if (!rc) return
  ctx.expectFail(["changed-binary-verified", "changed-binary-started"])
  const bin = rc.artifacts.find((a) => a.startsWith(hostTarget() + "/"))
  appendFileSync(path.join(rc.dir, bin), Buffer.from([0]))
  const r = await verify(ctx, rc.dir)
  const out = json(r.stdout.toString("utf8"))
  ctx.check("changed-binary-named", r.record.exit === 1 && (out?.problems ?? []).some((p) => p.startsWith(bin + ": sha256")), { exit: r.record.exit, problems: out?.problems })
  ctx.check("changed-binary-verified", out?.status === "verified", { status: out?.status })
  ctx.check("changed-binary-started", Boolean(out?.smoke), { smoke: out?.smoke ?? null })
}
