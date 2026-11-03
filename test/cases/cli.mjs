// Task 18's CLI as a repeatable case, run as a person would run it. Happy loads a disposable
// profile onto a disposable home: the plan asks for approval, the approved plan applies, and a
// second run has nothing to do. Failure passes a malformed flag, names no profile and declines
// the plan by approving another digest: each must exit with its documented code and leave the
// home exactly as it was.
import { createHash } from "node:crypto"
import { mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs"
import path from "node:path"
import { ROOT } from "../helpers/harness.mjs"

export const name = "cli"
export const tier = "F"

const put = (root, rel, text) => { mkdirSync(path.dirname(path.join(root, rel)), { recursive: true }); writeFileSync(path.join(root, rel), text) }
const digest = (root) => { const h = createHash("sha256"); const walk = (d) => { for (const e of readdirSync(d, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) { const f = path.join(d, e.name); h.update(f); if (e.isDirectory()) walk(f); else h.update(readFileSync(f)) } }; walk(root); return h.digest("hex") }

function setup(ctx) {
  const home = ctx.tmp("home")
  const dataRoot = ctx.tmp("data")
  put(dataRoot, "manifest.json", JSON.stringify({ files: [{ repo: "configs/tool/settings.json", live: "{HOME}/.tool/settings.json", rewritePaths: true }], dirs: [] }))
  put(dataRoot, "configs/tool/settings.json", '{"cache":"{{HOME_FS}}/.tool/cache"}')
  put(home, ".tool/settings.json", '{"cache":"old"}')
  const env = { ...ctx.env(), HOME: home, USERPROFILE: home, AGENV_STATE_ROOT: path.join(ctx.tmp("state"), "s") }
  delete env.AGENV_DATA_ROOT
  const cli = async (...args) => {
    const r = await ctx.run(process.execPath, [path.join(ROOT, "bin", "agenv.mjs"), ...args], { env, timeoutMs: 120_000, expectExit: "any" })
    let json = null
    try { json = JSON.parse(r.stdout.toString()) } catch {}
    return { exit: r.record.exit, json }
  }
  return { home, dataRoot, cli }
}

export async function happy(ctx) {
  const { home, dataRoot, cli } = setup(ctx)
  const plan = await cli("load", "--data-root", dataRoot, "--json")
  ctx.check("plan-asks-approval", plan.exit === 3 && plan.json?.plan?.actions?.length === 1, { exit: plan.exit })
  const applied = await cli("load", "--data-root", dataRoot, "--approve", plan.json.plan.digest, "--json")
  ctx.check("approved-plan-applies", applied.exit === 0 && readFileSync(path.join(home, ".tool", "settings.json"), "utf8").includes(".tool/cache"), { exit: applied.exit })
  ctx.check("same-action-identity", JSON.stringify(applied.json?.results?.map((r) => r.actionId)) === JSON.stringify(plan.json.plan.actions.map((a) => a.actionId)), null)
  const again = await cli("load", "--data-root", dataRoot, "--json")
  ctx.check("second-run-noop", again.exit === 0 && again.json?.plan?.actions?.length === 0, { exit: again.exit })
  const doctor = await cli("doctor", "--data-root", dataRoot, "--json")
  ctx.check("doctor-shared-shape", [0, 5].includes(doctor.exit) && doctor.json?.command === "doctor", { exit: doctor.exit })
}

export async function failure(ctx) {
  const { home, dataRoot, cli } = setup(ctx)
  const before = digest(home)
  const malformed = await cli("load", "--data-rot", dataRoot)
  ctx.check("malformed-flag-exits-2", malformed.exit === 2, { exit: malformed.exit })
  const missing = await cli("load", "--json")
  ctx.check("missing-profile-exits-2", missing.exit === 2, { exit: missing.exit })
  const declined = await cli("load", "--data-root", dataRoot, "--approve", "0".repeat(64), "--json")
  ctx.check("declined-consent-exits-3", declined.exit === 3, { exit: declined.exit })
  ctx.check("declined-plan-applied", declined.json?.results?.length > 0, null)
  ctx.check("home-unchanged", digest(home) === before, null)
  ctx.expectFail(["declined-plan-applied"])
}
