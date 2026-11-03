// Final wave F3, journey init: init creates a profile in an empty data root, and a second init changes nothing.
// Runs only on a clean guest restored from its base snapshot (--live <guest>); see test/helpers/journey.mjs.
import { finish, onGuest } from "../helpers/journey.mjs"

export const name = "journey-init"
export const tier = "F"

const guestOnly = (ctx) => ctx.inconclusive("journey-init runs only on a clean guest: node scripts/qa.mjs --case journey-init --variant happy --live <guest>")
export const happy = guestOnly
export const failure = guestOnly

export async function live(ctx, target) {
  const g = await onGuest(ctx, target)
  if (!g) return
  const data = g.join(g.home, "agenv-new-profile")
  const r = await g.agenv(["init", "--data-root", data])
  const manifest = await g.read(g.join(data, "manifest.json"))
  ctx.check("init-exits-0", r.exit === 0 && r.json?.status === "changed", { exit: r.exit, status: r.json?.status })
  ctx.check("manifest-present-in-guest", Boolean(manifest) && Array.isArray(JSON.parse(manifest).files), { bytes: manifest?.length ?? 0 })
  const again = await g.agenv(["init", "--data-root", data])
  ctx.check("second-init-changes-nothing", again.exit === 0 && again.json?.status === "satisfied" && (await g.read(g.join(data, "manifest.json"))) === manifest, { exit: again.exit, status: again.json?.status })
  await g.capture("after")
  finish(ctx, g)
}
