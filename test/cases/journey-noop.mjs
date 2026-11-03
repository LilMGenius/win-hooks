// Final wave F3, journey noop: after a load, the same load again exits 0, reports every action satisfied and changes no file in the home setting, the profile or agenv's state.
// Runs only on a clean guest restored from its base snapshot (--live <guest>); see test/helpers/journey.mjs.
import { finish, onGuest, seedProfile, stateRoot } from "../helpers/journey.mjs"

export const name = "journey-noop"
export const tier = "F"

const guestOnly = (ctx) => ctx.inconclusive("journey-noop runs only on a clean guest: node scripts/qa.mjs --case journey-noop --variant happy --live <guest>")
export const happy = guestOnly
export const failure = guestOnly

export async function live(ctx, target) {
  const g = await onGuest(ctx, target)
  if (!g) return
  const p = await seedProfile(g)
  const plan = await g.agenv(["load", "--data-root", p.data])
  const first = await g.agenv(["load", "--data-root", p.data, "--approve", plan.json?.plan?.digest ?? "none"])
  ctx.check("first-load-applied", first.exit === 0, { exit: first.exit })
  const dirs = [g.join(g.home, ".agenv-journey"), p.data, g.join(stateRoot(g), "journal")]
  const before = []
  for (const d of dirs) before.push(await g.treeDigest(d))
  const again = await g.agenv(["load", "--data-root", p.data])
  const after = []
  for (const d of dirs) after.push(await g.treeDigest(d))
  ctx.check("noop-exits-0-all-satisfied", again.exit === 0 && again.json?.status === "satisfied" && again.json?.plan?.actions?.length === 0, { exit: again.exit, status: again.json?.status })
  ctx.check("zero-resources-changed", before.every((d, i) => d === after[i]) && before[0] !== "absent", { dirs: dirs.map((d, i) => ({ dir: d, before: before[i], after: after[i] })) })
  await g.capture("after")
  finish(ctx, g)
}
