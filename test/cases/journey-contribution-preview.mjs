// Final wave F3, journey contribution-preview: a gap finding becomes a reviewable issue draft that exits 0, is stored pending in the guest and is sent only by its own send approved with the exact preview.
// Runs only on a clean guest restored from its base snapshot (--live <guest>); see test/helpers/journey.mjs.
import { finish, onGuest, stateRoot } from "../helpers/journey.mjs"

export const name = "journey-contribution-preview"
export const tier = "F"

const guestOnly = (ctx) => ctx.inconclusive("journey-contribution-preview runs only on a clean guest: node scripts/qa.mjs --case journey-contribution-preview --variant happy --live <guest>")
export const happy = guestOnly
export const failure = guestOnly

export async function live(ctx, target) {
  const g = await onGuest(ctx, target)
  if (!g) return
  const draftFile = (id) => g.join(stateRoot(g), "contributions", id + ".json")
  const r = await g.agenv(["contribute", "--adapter", "ghostty", "--os", g.win ? "windows" : "linux", "--operation", "install", "--kind", "gap"])
  const d = r.json?.draft
  ctx.check("contribution-preview-exits-0", r.exit === 0 && d?.kind === "issue" && /^c-[0-9a-f]{16}$/.test(d?.id ?? "") && typeof d?.preview === "string", { exit: r.exit, status: r.json?.status, id: d?.id, kind: d?.kind, target: d?.target })
  const stored = d?.id ? JSON.parse((await g.read(draftFile(d.id))) ?? "null") : null
  ctx.check("draft-stored-in-guest-unsent", stored?.id === d?.id && stored?.state === "pending" && !stored?.ref && stored?.draft?.preview === d?.preview, { state: stored?.state, ref: stored?.ref ?? null })
  ctx.check("preview-carries-no-home-path", Boolean(d?.body) && !d.body.includes(g.home) && !d.body.includes(g.home.replaceAll("\\", "/")), { title: d?.title })
  const wrong = await g.agenv(["contribute", "--send", d?.id ?? "c-0000000000000000", "--approve", "0".repeat(64)])
  const after = d?.id ? JSON.parse((await g.read(draftFile(d.id))) ?? "null") : null
  ctx.check("send-without-the-exact-preview-refused", wrong.exit === 3 && after?.state === "pending" && !after?.ref, { exit: wrong.exit, state: after?.state })
  await g.capture("after")
  finish(ctx, g)
}
