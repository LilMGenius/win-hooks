// Final wave F3, journey update: the older candidate is installed and loads the profile, the newer candidate is installed over it, the next launch resolves to the newer agenv, and the loaded state survives with nothing left to do.
// Runs only on a clean guest restored from its base snapshot (--live <guest>); see test/helpers/journey.mjs.
import { candidate, finish, onGuest, seedProfile } from "../helpers/journey.mjs"

export const name = "journey-update"
export const tier = "F"

const guestOnly = (ctx) => ctx.inconclusive("journey-update runs only on a clean guest: node scripts/qa.mjs --case journey-update --variant happy --live <guest>")
export const happy = guestOnly
export const failure = guestOnly

export async function live(ctx, target) {
  // --param older=<ref> names the installed release to update from (default the parent commit).
  const older = await candidate(ctx, ctx.params.older ?? "HEAD~1")
  const newer = await candidate(ctx, "HEAD")
  if (!older || !newer) return
  const g = await onGuest(ctx, target, { rc: older })
  if (!g) return
  const p = await seedProfile(g)
  const plan = await g.agenv(["load", "--data-root", p.data])
  await g.agenv(["load", "--data-root", p.data, "--approve", plan.json?.plan?.digest ?? "none"])
  const newDir = g.join(g.base, "rc-new")
  ctx.check("newer-candidate-pushed", await g.push(newer.dir, newDir), { commit: newer.commit })
  const inst = await g.install(newDir)
  const res = await g.resolves()
  ctx.check("update-exits-0", inst.exit === 0, { exit: inst.exit, stdout: inst.stdout.trim().slice(-200) })
  ctx.check("next-launch-resolves-newer", res.exit === 0 && res.commit === newer.commit && res.commit !== older.commit && res.verified === true, { path: res.path, commit: res.commit, older: older.commit, newer: newer.commit })
  const after = await g.agenv(["load", "--data-root", p.data])
  ctx.check("loaded-state-survives-update", after.exit === 0 && after.json?.plan?.actions?.length === 0, { exit: after.exit })
  await g.capture("after")
  finish(ctx, g)
}
