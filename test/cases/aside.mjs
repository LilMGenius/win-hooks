// Task 45 adapter aside: settings without the omitted account paths, secrets named only, the
// pinned installer planned per OS, and a release without a recorded digest refused before running.
import { checkSettings, mod, plantFiles } from "../adapters/settings-case.mjs"

export const name = "aside"
export const tier = "F"
const VERSION = "1.26.1028.2335"

async function run(ctx, { version }) {
  const A = await mod("adapters/aside/adapter.mjs")
  const L = await mod("src/lifecycle.mjs")
  const P = await mod("src/profiles/files.mjs")
  const a = A.adapters[0]
  const extra = plantFiles(ctx, A.FILES, ctx.home)
  const c = { platform: process.platform, home: ctx.home, env: { ...ctx.env(), ...extra, PATH: "" }, freshWhich: async () => null }
  const d = await a.detect(c)
  checkSettings(ctx, d, A.FILES)
  const s = { routineDeviceId: "x", paymentUse: { cards: [1], defaultCardId: "y", keep: true }, communication: { identities: [1], other: 1 }, externalPasswordManagers: [1], timezone: "UTC" }
  // The omit list the adapter declares, applied by the function save itself strips with.
  const stripped = JSON.parse(P.stripPaths(JSON.stringify(s), A.FILES[0].omit))
  ctx.check("account-paths-omitted", !("routineDeviceId" in stripped) && !("cards" in stripped.paymentUse) && stripped.paymentUse.keep === true && !("identities" in stripped.communication) && !("externalPasswordManagers" in stripped) && stripped.timezone === "UTC", stripped)
  for (const platform of ["win32", "darwin", "linux"]) {
    const p = L.planOperation(a, "install", { platform, home: ctx.home, env: c.env }, { version: VERSION })
    ctx.check("installer-pinned-on-" + platform, p.status === "planned" && p.steps[0].script.sha256 === A.SCRIPTS[VERSION][platform === "win32" ? "ps1" : "sh"].sha256, p)
  }
  const pf = await L.preflight(a, "install", { platform: "win32", home: ctx.home, env: c.env }, { version }, { installed: false })
  ctx.check("release-pinned", pf.status === "planned", pf.blocked ?? null)
  if (version !== VERSION) ctx.check("unpinned-release-refused", pf.blocked?.code === "no-digest", pf.blocked)
  await ctx.run(process.execPath, ["-e", "process.exit(0)"])
}

export async function happy(ctx) { await run(ctx, { version: VERSION }) }
export async function failure(ctx) {
  await run(ctx, { version: "1.0.0.0" })
  ctx.expectFail(["release-pinned"])
}


export async function live(ctx, target) {
  const { liveCase } = await import("../adapters/settings-case.mjs")
  await liveCase(ctx, target, "aside", { version: "1.26.1028.2335", needNode: false, installs: true })
}
