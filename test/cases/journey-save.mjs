// Final wave F3, journey save: a changed setting in the guest user's home is previewed, approved and written into the profile with the home path tokenized.
// Runs only on a clean guest restored from its base snapshot (--live <guest>); see test/helpers/journey.mjs.
import { finish, onGuest, seedProfile } from "../helpers/journey.mjs"

export const name = "journey-save"
export const tier = "F"

const guestOnly = (ctx) => ctx.inconclusive("journey-save runs only on a clean guest: node scripts/qa.mjs --case journey-save --variant happy --live <guest>")
export const happy = guestOnly
export const failure = guestOnly

export async function live(ctx, target) {
  const g = await onGuest(ctx, target)
  if (!g) return
  const p = await seedProfile(g)
  await g.write(p.live, JSON.stringify({ cache: g.home.replaceAll("\\", "/") + "/.agenv-journey/cache", theme: "dark" }))
  const preview = await g.agenv(["save", "--data-root", p.data])
  ctx.check("preview-asks-consent", preview.exit === 3 && preview.json?.preview?.changes?.length === 1, { exit: preview.exit, changes: preview.json?.preview?.changes?.map((c) => c.path) })
  const saved = await g.agenv(["save", "--data-root", p.data, "--approve", preview.json?.preview?.digest ?? "none"])
  const file = await g.read(g.join(p.data, "configs", "journey", "settings.json"))
  ctx.check("save-exits-0", saved.exit === 0, { exit: saved.exit, written: saved.json?.written })
  ctx.check("profile-file-written-in-guest", Boolean(file) && file.includes('"theme":"dark"') && file.includes("{{HOME_FS}}") && !file.includes(g.home.replaceAll("\\", "/")), { file })
  await g.capture("after")
  finish(ctx, g)
}
