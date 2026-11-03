// Task 14. A fresh terminal (a login shell started with a cleared environment) and a desktop
// launch are separate cells, each finding the command or failing on its own. Tier F runs on a
// POSIX host in a temporary home: the terminal half is a real login shell, the Linux desktop half
// needs a systemd user manager and is listed as not run without one, and the macOS desktop cell
// stays unverified because no licensed macOS guest exists. The live run uses the Ubuntu clean guest:
// both cells fail before the change, the change is planned from the guest's own files and applied,
// and both cells then select the intended command; a desktop-only gap must show as its own failure.
import { chmodSync, mkdirSync, writeFileSync } from "node:fs"
import os from "node:os"
import path from "node:path"
import { applyPlan, classify, desktopProbe, planPosixPath, terminalProbe } from "../../src/platform/posix-path.mjs"
import { guestRun, pickGuest, restoreGuest } from "../helpers/lab.mjs"

export const name = "posix-path"
export const tier = "F"

const COMMAND = "agenvprobe"

function posixOnly(ctx) {
  if (process.platform === "linux" || process.platform === "darwin") return true
  ctx.inconclusive("the POSIX launch case needs a Linux or macOS host; on Windows it runs only with --live in the Ubuntu guest")
  return false
}

function probeInstall(home) {
  const dir = path.join(home, ".agenv", "bin")
  mkdirSync(dir, { recursive: true })
  writeFileSync(path.join(dir, COMMAND), "#!/bin/sh\necho " + COMMAND + " 1.0.0\n")
  chmodSync(path.join(dir, COMMAND), 0o755)
  return dir
}

const user = () => os.userInfo().username
const shells = () => (process.platform === "darwin" ? ["/bin/bash", "/bin/zsh"] : ["/bin/bash"])

async function terminal(ctx, home, dir, shell) {
  const argv = terminalProbe({ shell, home, user: user(), command: COMMAND })
  const r = await ctx.run(argv[0], argv.slice(1), { expectExit: "any" })
  return classify("terminal", { exit: r.record.exit, stdout: r.stdout.toString() }, dir)
}

export async function happy(ctx) {
  if (!posixOnly(ctx)) return
  const home = ctx.tmp("home")
  writeFileSync(path.join(home, ".profile"), "# existing profile\n")
  const dir = probeInstall(home)
  for (const shell of shells()) {
    const before = await terminal(ctx, home, dir, shell)
    ctx.check("terminal-misses-before-" + path.basename(shell), before.status === "failed", before)
  }
  const plan = planPosixPath({ platform: process.platform, home, dir, shell: process.platform === "darwin" ? "/bin/zsh" : "/bin/bash" })
  applyPlan(plan)
  for (const shell of shells()) {
    const after = await terminal(ctx, home, dir, shell)
    ctx.check("terminal-selects-intended-" + path.basename(shell), after.status === "satisfied" && after.version === COMMAND + " 1.0.0", after)
  }
  const again = planPosixPath({ platform: process.platform, home, dir, shell: process.platform === "darwin" ? "/bin/zsh" : "/bin/bash" })
  ctx.check("second-plan-is-satisfied", again.status === "satisfied", again)
  if (process.platform === "darwin") ctx.notRun("desktop-selects-intended", "macOS desktop launches go through launchd in a GUI session; no licensed macOS clean guest exists, so the cell stays unverified")
  else ctx.notRun("desktop-selects-intended", "the desktop probe runs in the real home's systemd user manager; it runs only with --live in the Ubuntu guest")
}

// Plants a login-file shadow (the block in ~/.profile while a ~/.bash_profile exists, which bash
// reads instead) and an unreadable startup file that must fail the plan while the rest is planned.
export async function failure(ctx) {
  if (!posixOnly(ctx)) return
  const home = ctx.tmp("home")
  const dir = probeInstall(home)
  writeFileSync(path.join(home, ".profile"), "# profile\n")
  applyPlan(planPosixPath({ platform: "linux", home, dir, shell: "/bin/bash" }))
  writeFileSync(path.join(home, ".bash_profile"), "# a later bash_profile shadows .profile\n")
  const shadowed = await terminal(ctx, home, dir, "/bin/bash")
  ctx.check("shadowed-terminal-satisfied", shadowed.status === "satisfied", shadowed)

  const denied = ctx.tmp("denied")
  writeFileSync(path.join(denied, ".profile"), "x\n")
  chmodSync(path.join(denied, ".profile"), 0)
  const plan = planPosixPath({ platform: process.platform, home: denied, dir, shell: "/bin/bash" })
  chmodSync(path.join(denied, ".profile"), 0o644)
  ctx.check("denied-source-plan-succeeds", plan.status !== "failed", { status: plan.status, failures: plan.failures.map((f) => f.code) })
  ctx.check("other-sources-still-planned", plan.actions.length > 0, { actions: plan.actions.length })
  // Run as root, the planted denial cannot happen; the receipt then shows that check passing.
  ctx.expectFail(process.getuid?.() === 0 ? ["shadowed-terminal-satisfied"] : ["shadowed-terminal-satisfied", "denied-source-plan-succeeds"])
}

const b64 = (s) => Buffer.from(s).toString("base64")

// Reads the guest's startup files into a local mirror home, so the same planner runs on them.
async function mirror(ctx, guest, guestHome) {
  const files = [".profile", ".bash_profile", ".bash_login", ".zprofile", ".config/environment.d/995-agenv-path.conf"]
  const r = await guestRun(ctx, guest, ["sh", "-c", "cd \"$HOME\" && for f in " + files.join(" ") + "; do [ -f \"$f\" ] && printf '%s %s\\n' \"$f\" \"$(base64 -w0 \"$f\")\"; done; true"])
  const local = ctx.tmp("mirror")
  for (const line of (r?.stdout ?? "").trim().split("\n").filter(Boolean)) {
    const [rel, data = ""] = line.split(" ")
    mkdirSync(path.dirname(path.join(local, rel)), { recursive: true })
    writeFileSync(path.join(local, rel), Buffer.from(data, "base64"))
  }
  return local
}

// Applies a plan made against the mirror to the guest's own files.
async function applyInGuest(ctx, guest, plan, local, guestHome) {
  for (const a of plan.actions) {
    const rel = path.relative(local, a.file).split(path.sep).join("/")
    const target = guestHome + "/" + rel
    const op = a.kind === "append" ? ">>" : ">"
    await guestRun(ctx, guest, ["sh", "-c", "mkdir -p \"$(dirname '" + target + "')\" && printf %s " + b64(a.content) + " | base64 -d " + op + " '" + target + "'"])
  }
}

async function guestCell(ctx, guest, context, argv, dir) {
  const r = await guestRun(ctx, guest, argv)
  return classify(context, { exit: r?.exit, stdout: r?.stdout }, dir)
}

export async function live(ctx, target) {
  const guest = pickGuest(target.guest)
  if (!guest || guest.os !== "linux") return ctx.inconclusive("no registered Linux guest named " + target.guest)
  if (!(await restoreGuest(ctx, guest))) return
  const guestHome = ["", "home", guest.user].join("/")
  const dir = guestHome + "/.agenv/bin"
  const made = await guestRun(ctx, guest, ["sh", "-c", "mkdir -p " + dir + " && printf '%s\\n' '#!/bin/sh' 'echo " + COMMAND + " 1.0.0' > " + dir + "/" + COMMAND + " && chmod +x " + dir + "/" + COMMAND + " && echo ok"])
  ctx.check("probe-installed", made?.exit === 0 && made.stdout.trim() === "ok", null)
  const term = () => terminalProbe({ shell: "/bin/bash", home: guestHome, user: guest.user, command: COMMAND })
  const desk = () => desktopProbe({ command: COMMAND })

  const t0 = await guestCell(ctx, guest, "terminal", term(), dir)
  const d0 = await guestCell(ctx, guest, "desktop", desk(), dir)
  ctx.check("both-miss-before", t0.status === "failed" && d0.status === "failed", { terminal: t0, desktop: d0 })

  const local = await mirror(ctx, guest, guestHome)
  const plan = planPosixPath({ platform: "linux", home: local, dir, shell: "/bin/bash" })
  ctx.check("plan-from-guest-files", plan.status === "planned" && plan.actions.length === 2, { files: plan.actions.map((a) => path.relative(local, a.file)) })

  // Terminal half only: the desktop cell must report its own failure.
  await applyInGuest(ctx, guest, { ...plan, actions: plan.actions.filter((a) => a.kind === "append") }, local, guestHome)
  const t1 = await guestCell(ctx, guest, "terminal", term(), dir)
  const d1 = await guestCell(ctx, guest, "desktop", desk(), dir)
  ctx.check("terminal-alone-diverges", t1.status === "satisfied" && d1.status === "failed", { terminal: t1, desktop: d1 })

  await applyInGuest(ctx, guest, { ...plan, actions: plan.actions.filter((a) => a.kind !== "append") }, local, guestHome)
  const t2 = await guestCell(ctx, guest, "terminal", term(), dir)
  const d2 = await guestCell(ctx, guest, "desktop", desk(), dir)
  ctx.check("terminal-selects-intended", t2.status === "satisfied" && t2.version === COMMAND + " 1.0.0", t2)
  ctx.check("desktop-selects-intended", d2.status === "satisfied" && d2.version === COMMAND + " 1.0.0", d2)
  const again = planPosixPath({ platform: "linux", home: await mirror(ctx, guest, guestHome), dir, shell: "/bin/bash" })
  ctx.check("second-plan-is-satisfied", again.status === "satisfied", { actions: again.actions.length })
}
