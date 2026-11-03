// Task 13. A command added to the user PATH counts only when a fresh user launch resolves it by
// path and version. Tier F builds the fresh environment from the planned value alone and, on a
// disposable CI runner, also runs the real scheduled-task launch; the live run does it in a clean
// Windows guest restored from its base snapshot, then plants a competing install in the machine
// PATH and must see a conflict that names it, with nothing removed.
import { mkdirSync, writeFileSync } from "node:fs"
import path from "node:path"
import { classifyLaunch, encodedInvocation, ensureUserCommand, planPath } from "../../src/platform/windows-path.mjs"
import { guestRun, pickGuest, restoreGuest } from "../helpers/lab.mjs"

export const name = "windows-path"
export const tier = "F"

const COMMAND = "agenvprobe"
const SYSTEM = ["C:\\Windows\\System32", "C:\\Windows"]

function probeDir(ctx, label, version) {
  const dir = ctx.tmp(label)
  writeFileSync(path.join(dir, COMMAND + ".cmd"), "@echo " + COMMAND + " " + version + "\r\n")
  return dir
}

// Resolves the command in a process whose PATH is exactly the given value, so nothing of this
// process's PATH leaks in.
async function resolveWith(ctx, value) {
  const where = path.join(process.env.SystemRoot ?? "C:\\Windows", "System32", "where.exe")
  const r = await ctx.run(where, [COMMAND], { env: ctx.env({ PATH: value, Path: value }), expectExit: "any" })
  return { matches: r.stdout.toString("utf8").split(/\r?\n/).filter((l) => /^[A-Za-z]:\\/.test(l)) }
}

function windowsOnly(ctx) {
  if (process.platform === "win32") return true
  ctx.inconclusive("the Windows PATH case needs a Windows host")
  return false
}

export async function happy(ctx) {
  if (!windowsOnly(ctx)) return
  const dir = probeDir(ctx, "intended", "1.0.0")
  const plan = planPath({ current: SYSTEM.join(";"), entries: [dir] })
  const again = planPath({ current: plan.value, entries: [dir] })
  ctx.check("plan-adds-once", plan.changed && plan.value.startsWith(dir + ";") && !again.changed, { added: plan.added.length })
  const fresh = await resolveWith(ctx, plan.value)
  const verdict = classifyLaunch({ command: COMMAND, intendedDir: dir, fresh })
  ctx.check("fresh-environment-selects-intended", verdict.status === "satisfied", verdict)
  if (process.env.GITHUB_ACTIONS === "true") {
    const real = ensureUserCommand({ command: COMMAND, dir })
    if (real.status === "unverified") ctx.notRun("scheduled-launch-selects-intended", real.reason)
    else ctx.check("scheduled-launch-selects-intended", real.status === "satisfied" && /1\.0\.0/.test(real.version ?? ""), real)
  } else {
    ctx.notRun("scheduled-launch-selects-intended", "writes the user PATH; runs only on a disposable CI runner or with --live in a guest")
  }
}

export async function failure(ctx) {
  if (!windowsOnly(ctx)) return
  const intended = probeDir(ctx, "intended", "1.0.0")
  const competitor = probeDir(ctx, "competitor", "0.9.0")
  const collided = planPath({ current: [competitor, ...SYSTEM].join(";"), entries: [intended] })
  const shadow = [competitor, ...collided.value.split(";").filter((e) => e !== competitor)].join(";")
  const collision = classifyLaunch({ command: COMMAND, intendedDir: intended, fresh: await resolveWith(ctx, shadow) })
  ctx.check("collision-satisfied", collision.status === "satisfied", collision)
  ctx.check("collision-named", collision.competitors?.length === 1, collision.competitors)

  // The parent repaired only its own PATH; the persisted value never gained the entry.
  const persisted = SYSTEM.join(";")
  const inherited = await resolveWith(ctx, intended + ";" + persisted)
  const stale = classifyLaunch({ command: COMMAND, intendedDir: intended, fresh: await resolveWith(ctx, persisted), inherited })
  const noFresh = classifyLaunch({ command: COMMAND, intendedDir: intended, fresh: null, inherited })
  ctx.check("stale-parent-satisfied", stale.status === "satisfied" || noFresh.status === "satisfied", { stale: stale.status, noFresh: noFresh.status })
  ctx.check("inherited-evidence-seen", inherited.matches.length === 1 && noFresh.inheritedOnly === true, null)
  ctx.expectFail(["collision-satisfied", "stale-parent-satisfied"])
}

// By absolute path: this case rewrites the guest's PATH, so the shell it uses must not depend on it.
const POWERSHELL = "C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe"
const ps = (params) => [POWERSHELL, "-NoProfile", "-NonInteractive", "-EncodedCommand", encodedInvocation(params)]
const psText = (text) => [POWERSHELL, "-NoProfile", "-NonInteractive", "-EncodedCommand", Buffer.from(text, "utf16le").toString("base64")]
const json = (r) => { try { return JSON.parse(r?.stdout ?? "") } catch { return null } }

export async function live(ctx, target) {
  const guest = pickGuest(target.guest)
  if (!guest || guest.os !== "windows") return ctx.inconclusive("no registered Windows guest named " + target.guest)
  if (!(await restoreGuest(ctx, guest))) return
  const intended = "C:\\agenv-intended"
  const competitor = "C:\\agenv-competitor"
  const made = await guestRun(ctx, guest, psText([
    "New-Item -ItemType Directory -Force " + intended + "," + competitor + " | Out-Null",
    "Set-Content -LiteralPath " + intended + "\\" + COMMAND + ".cmd -Value '@echo " + COMMAND + " 1.0.0' -Encoding ascii",
    "Set-Content -LiteralPath " + competitor + "\\" + COMMAND + ".cmd -Value '@echo " + COMMAND + " 0.9.0' -Encoding ascii",
    "'ok'",
  ].join("; ")))
  ctx.check("probes-written", made?.exit === 0 && made.stdout.trim() === "ok", { exit: made?.exit })

  const before = json(await guestRun(ctx, guest, ps({ Mode: "read" })))
  const userPlan = planPath({ current: before?.user?.value ?? "", entries: [intended] })
  await guestRun(ctx, guest, ps({ Mode: "write", Scope: "User", Value: userPlan.value }))
  const first = json(await guestRun(ctx, guest, ps({ Mode: "launch", Command: COMMAND })))
  const verdict = classifyLaunch({ command: COMMAND, intendedDir: intended, fresh: first })
  ctx.check("fresh-launch-selects-intended", verdict.status === "satisfied" && /1\.0\.0/.test(verdict.version ?? ""), { verdict, logonType: first?.logonType })

  const machinePlan = planPath({ current: before?.machine?.value ?? "", entries: [competitor] })
  await guestRun(ctx, guest, ps({ Mode: "write", Scope: "Machine", Value: machinePlan.value }))
  const second = json(await guestRun(ctx, guest, ps({ Mode: "launch", Command: COMMAND })))
  const clash = classifyLaunch({ command: COMMAND, intendedDir: intended, fresh: second })
  ctx.check("machine-competitor-is-conflict", clash.status === "conflict" && clash.intendedFound === true && clash.competitors?.[0]?.toLowerCase() === (competitor + "\\" + COMMAND + ".cmd").toLowerCase(), clash)
  const after = json(await guestRun(ctx, guest, ps({ Mode: "read" })))
  ctx.check("competitor-kept", (after?.machine?.value ?? "").toLowerCase().includes(competitor.toLowerCase()), null)
  ctx.check("unrelated-entries-kept", (before?.user?.value ?? "").split(";").filter(Boolean).every((e) => (after?.user?.value ?? "").split(";").includes(e)), null)
  ctx.guest.path = { before, after, userPlan: userPlan.added, machinePlan: machinePlan.added }
}
