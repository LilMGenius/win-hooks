// Final wave F3, journey denied-consent: a load approved with a digest other than the plan's exits 3, writes no setting and creates no agenv state.
// Runs only on a clean guest restored from its base snapshot (--live <guest>); see test/helpers/journey.mjs.
import { finish, onGuest, seedProfile, stateRoot } from "../helpers/journey.mjs"

export const name = "journey-denied-consent"
export const tier = "F"

const guestOnly = (ctx) => ctx.inconclusive("journey-denied-consent runs only on a clean guest: node scripts/qa.mjs --case journey-denied-consent --variant happy --live <guest>")
export const happy = guestOnly
export const failure = guestOnly

export async function live(ctx, target) {
  const g = await onGuest(ctx, target)
  if (!g) return
  const p = await seedProfile(g)
  const plan = await g.agenv(["load", "--data-root", p.data])
  const wrong = "0".repeat(64)
  ctx.check("plan-has-a-digest", plan.exit === 3 && typeof plan.json?.plan?.digest === "string" && plan.json.plan.digest !== wrong, { exit: plan.exit, digest: plan.json?.plan?.digest })
  const refused = await g.agenv(["load", "--data-root", p.data, "--approve", wrong])
  ctx.check("denied-consent-exits-3", refused.exit === 3, { exit: refused.exit, status: refused.json?.status })
  ctx.check("setting-not-written", (await g.read(p.live)) === null, { live: p.live })
  ctx.check("no-state-created", (await g.treeDigest(stateRoot(g))) === "absent", { stateRoot: stateRoot(g) })
  await g.capture("after")
  finish(ctx, g)
}
