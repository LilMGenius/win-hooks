// Task 44's case. The happy variant is tier G: it restores a registered clean guest from its base
// snapshot, runs a command that dirties it, collects the result, restores again and proves the dirt
// is gone, then creates and discards a throwaway guest. The failure variant is tier F: a dirty-guest
// receipt, a guest receipt without its snapshot, a denied hypervisor consent, a simulated
// Hyper-V-capable host and a live run aimed at this host, each of which must be refused.
import { randomUUID } from "node:crypto"
import { readFileSync, writeFileSync } from "node:fs"
import os from "node:os"
import path from "node:path"
import { ROOT } from "../helpers/harness.mjs"
import { listGuests } from "../../lab/registry.mjs"

export const name = "lab"
export const tier = "G"
export const tierFor = (variant) => (variant === "happy" ? "G" : "F")

const LAB = path.join(ROOT, "lab", "lab.mjs")
const QA = path.join(ROOT, "scripts", "qa.mjs")

async function lab(ctx, args, opts = {}) {
  const r = await ctx.run(process.execPath, [LAB, ...args], { timeoutMs: 90_000, ...opts })
  let json = null
  try { json = JSON.parse(r.stdout.toString("utf8")) } catch {}
  return { ...r, json }
}

function pickGuest(ctx, wanted) {
  const guests = listGuests().filter((g) => !g.scratch)
  return wanted ? guests.find((g) => g.name === wanted) : guests.find((g) => g.os === "windows") ?? guests[0]
}

export async function happy(ctx, wanted = ctx.params.guest) {
  if (process.platform !== "win32") return ctx.inconclusive("the lab's only implemented rung is Hyper-V on Windows")
  const guest = pickGuest(ctx, wanted)
  if (!guest) return ctx.inconclusive("no registered clean guest" + (wanted ? " named " + wanted : "") + "; provision one with lab/lab.mjs provision")

  const probe = await lab(ctx, ["probe"])
  ctx.check("probe-selects-guest-backend", probe.json?.selection?.rung === guest.backend, { selected: probe.json?.selection, registered: guest.backend })

  const restored = await lab(ctx, ["restore", "--name", guest.name])
  ctx.check("restored-from-base", restored.json?.ready === true && restored.json?.snapshotId === guest.snapshotId, { snapshotId: restored.json?.snapshotId, ready: restored.json?.ready })

  const token = "agenv-" + randomUUID()
  const linux = guest.os === "linux"
  // /var/tmp survives a reboot, so only the snapshot restore can remove the Linux marker.
  const marker = linux ? "/var/tmp/agenv-marker.txt" : "C:\\agenv-marker.txt"
  const write = linux
    ? ["sh", "-c", "printf '%s\\n' " + token + " > " + marker + " && cat " + marker]
    : ["powershell.exe", "-NoProfile", "-Command", "Set-Content -LiteralPath " + marker + " -Value " + token + "; Get-Content -LiteralPath " + marker]
  const probeMarker = linux
    ? ["sh", "-c", "if [ -e " + marker + " ]; then echo dirty; else echo clean; fi"]
    : ["powershell.exe", "-NoProfile", "-Command", "if (Test-Path -LiteralPath " + marker + ") { 'dirty' } else { 'clean' }"]
  const dirty = await lab(ctx, ["run", "--name", guest.name, "--", ...write])
  ctx.check("guest-ran-command", dirty.json?.exit === 0 && dirty.json?.stdout?.trim() === token, { exit: dirty.json?.exit, stdoutBytes: dirty.json?.stdout?.length })
  ctx.check("ran-inside-guest", Boolean(dirty.json?.computerName) && dirty.json.computerName.toLowerCase() !== os.hostname().toLowerCase(), { computerName: dirty.json?.computerName })

  const dest = ctx.tmp("collected")
  const collected = await lab(ctx, ["collect", "--name", guest.name, "--path", marker, "--dest", dest])
  let content = null
  try { content = readFileSync(path.join(dest, "agenv-marker.txt"), "utf8").trim() } catch {}
  ctx.check("collected-guest-file", content === token, { files: collected.json?.collected?.length ?? 0 })

  const again = await lab(ctx, ["restore", "--name", guest.name])
  const clean = await lab(ctx, ["run", "--name", guest.name, "--", ...probeMarker])
  ctx.check("restore-discards-run-state", again.json?.ready === true && clean.json?.exit === 0 && clean.json?.stdout?.trim() === "clean", { second: clean.json?.stdout?.trim() })

  const scratch = "agenv-scratch-" + randomUUID().slice(0, 8)
  await lab(ctx, ["scratch", "--name", scratch])
  const gone = await lab(ctx, ["discard", "--name", scratch])
  ctx.check("discard-removes-guest", gone.json?.discarded === true && gone.json?.gone === true && !listGuests().some((g) => g.name === scratch), gone.json)

  ctx.guest = {
    backend: guest.backend,
    guestName: guest.name,
    guestOs: guest.os,
    guestBuild: dirty.json?.build ?? null,
    registeredBuild: guest.guestBuild,
    snapshotId: restored.json?.snapshotId ?? null,
    snapshotName: restored.json?.snapshotName ?? null,
    restoreStartedAt: restored.json?.restoreStartedAt ?? null,
    restoredAt: restored.json?.restoredAt ?? null,
    readyAt: restored.json?.readyAt ?? null,
    runStartedAt: dirty.json?.runStartedAt ?? null,
    runEndedAt: dirty.json?.runEndedAt ?? null,
    evaluation: guest.evaluation ?? null,
    selection: probe.json?.selection ?? null,
    hostEdition: probe.json?.facts?.edition ?? null,
    hostBuild: probe.json?.facts?.build ?? null,
  }
  ctx.check("restore-precedes-run", Date.parse(ctx.guest.restoredAt) <= Date.parse(ctx.guest.runStartedAt), { restoredAt: ctx.guest.restoredAt, runStartedAt: ctx.guest.runStartedAt })
}

export const live = (ctx, target) => happy(ctx, target.guest)

const GUEST = { backend: "hyperv", guestName: "fixture", guestBuild: "1.0", snapshotId: "s", restoredAt: "2026-11-03T00:00:00Z", runStartedAt: "2026-11-03T00:00:01Z" }
const plantCase = (n, guest) => [
  "export const name = " + JSON.stringify(n),
  'export const tier = "G"',
  "export async function happy(ctx) { await ctx.run(process.execPath, [\"-e\", \"0\"]); ctx.guest = " + JSON.stringify(guest) + "; ctx.check(\"ran\", true) }",
  "export const failure = happy",
].join("\n")

const HOME_HOST = { platform: "win32", edition: "Core", hyperV: { feature: "absent", service: "absent" }, sandbox: { feature: "absent", exe: false }, whp: "disabled", virtualbox: { installed: false }, qemu: { installed: false } }
const PRO_HOST = { platform: "win32", edition: "Professional", hyperV: { feature: "enabled", service: "running" }, sandbox: { feature: "enabled", exe: true }, whp: "disabled", virtualbox: { installed: false }, qemu: { installed: false } }

export async function failure(ctx) {
  const cases = ctx.tmp("cases")
  writeFileSync(path.join(cases, "dirty.mjs"), plantCase("dirty", { ...GUEST, restoredAt: "2026-11-03T00:00:02Z" }) + "\n")
  writeFileSync(path.join(cases, "nosnap.mjs"), plantCase("nosnap", { ...GUEST, snapshotId: undefined }) + "\n")
  for (const plant of ["dirty", "nosnap"]) {
    const r = await ctx.run(process.execPath, [QA, "--cases-dir", cases, "--case", plant, "--variant", "happy", "--evidence-dir", ctx.tmp("ev")], { expectExit: "any" })
    ctx.check(plant + "-guest-accepted", r.record.exit === 0, { exit: r.record.exit })
  }

  const home = path.join(ctx.tmp("facts"), "home.json")
  writeFileSync(home, JSON.stringify(HOME_HOST))
  const denied = await lab(ctx, ["probe", "--facts", home, "--consent", "denied"])
  const sel = denied.json?.selection
  ctx.check("denied-consent-promotes-windows", !(sel?.rung === "emulation" && sel?.windowsCell === "unverified"), sel)
  const asked = await lab(ctx, ["probe", "--facts", home])
  ctx.check("home-host-skips-consent", asked.json?.selection?.actions?.[0]?.status !== "needs-consent", asked.json?.selection)

  const pro = path.join(ctx.tmp("facts"), "pro.json")
  writeFileSync(pro, JSON.stringify(PRO_HOST))
  const routed = await lab(ctx, ["probe", "--facts", pro])
  ctx.check("capable-host-misrouted", routed.json?.selection?.rung !== "hyperv", routed.json?.selection)

  const self = await ctx.run(process.execPath, [QA, "--case", "lab", "--variant", "happy", "--evidence-dir", ctx.tmp("ev"), "--live", "localhost"], { expectExit: "any" })
  ctx.check("host-target-accepted", self.record.exit !== 2, { exit: self.record.exit })

  ctx.expectFail(["dirty-guest-accepted", "nosnap-guest-accepted", "denied-consent-promotes-windows", "home-host-skips-consent", "capable-host-misrouted", "host-target-accepted"])
}
