// Shared tier F body for the task-45 adapters: plants a tool's settings files and its secrets in a
// disposable home, runs the adapter's detection, and checks that settings are captured by digest
// while a secret is only reported present (its canary bytes never appear in what detection returns).
import { mkdirSync, writeFileSync } from "node:fs"
import path from "node:path"
import { pathToFileURL } from "node:url"
import { ROOT } from "../helpers/harness.mjs"

export const CANARY = "agenv-secret-canary-7f3a"
export const mod = (f) => import(pathToFileURL(path.join(ROOT, f)).href)

export function plantFiles(ctx, files, home) {
  const local = path.join(home, "AppData", "Local")
  for (const f of files) {
    const file = path.normalize(f.live.replace("{HOME}", home).replace("{LOCALAPPDATA}", local))
    mkdirSync(path.dirname(file), { recursive: true })
    writeFileSync(file, f.secret ? JSON.stringify({ token: CANARY }) : JSON.stringify({ planted: f.live }))
  }
  return { LOCALAPPDATA: local, USERPROFILE: home, HOME: home }
}

// Checks every adapter folder's settings declaration the same way.
export function checkSettings(ctx, detection, files) {
  const s = detection.settings ?? []
  ctx.check("settings-captured-by-digest", files.filter((f) => !f.secret).every((f) => s.some((x) => x.live === f.live && x.present && /^[0-9a-f]{64}$/.test(x.sha256 ?? ""))), s)
  ctx.check("secrets-named-not-read", files.filter((f) => f.secret).every((f) => s.some((x) => x.live === f.live && x.present && x.secret && x.sha256 === null)) && !JSON.stringify(detection).includes(CANARY), s.filter((x) => x.secret))
}

// Live (tier G) for the task-45 adapters on a restored Windows guest: one driver for all six. Happy
// installs the pinned version through the adapter's own route (node first for an npm tool), reads
// the tool back and, where the route exists, removes it. Failure asks for a version agenv carries no
// route for and checks the request is refused and the machine is as detection first found it.
// Detection after an install reads PATH from the registry the way a fresh launch does, since an
// installer's PATH change never reaches the process that ran it and the next agenv run starts fresh.
export const LIVE_DRIVER = [
  'import os from "node:os"',
  'const [appUrl, variant, id, version, needNode, badVersion] = process.argv.slice(2)',
  'const L = await import(appUrl + "src/lifecycle.mjs")',
  'const { builtinRegistry } = await import(appUrl + "src/inventory.mjs")',
  'const { readPath } = await import(appUrl + "src/platform/windows-path.mjs")',
  'const registry = await builtinRegistry()',
  'const ctx = { platform: process.platform, arch: process.arch, home: os.homedir(), env: { ...process.env } }',
  'const fresh = () => { const p = readPath(); const x = (v) => v.replace(/%([^%]+)%/g, (m, k) => process.env[k] ?? m); const env = { ...process.env }; for (const k of Object.keys(env)) if (k.toUpperCase() === "PATH") delete env[k]; env.Path = [p.machine.value, p.user.value].filter(Boolean).map(x).join(";"); return { ...ctx, env } }',
  'const out = { variant, id }',
  'const slim = (r) => ({ status: r.status, code: r.code ?? null, summary: String(r.summary ?? "").slice(-500) })',
  'const view = (d) => ({ installed: d.installed, executable: d.executable, version: d.route?.version ?? null, manager: d.route?.manager ?? null, settings: (d.settings ?? []).map((s) => [s.live, s.present, s.secret]) })',
  'try {',
  '  const a = registry.get(id)',
  '  if (needNode === "yes") out.node = slim(await L.applyOperation(registry.get("node"), "install", ctx, { version: registry.get("node").defaultVersion }))',
  '  out.before = view(await a.detect(ctx))',
  '  if (variant === "happy") {',
  '    out.install = out.before.installed && id === "windows-terminal" ? { status: "satisfied", summary: "already present" } : slim(await L.applyOperation(a, "install", ctx, { version }))',
  '    out.after = view(await a.detect(fresh()))',
  '    out.uninstallPlan = L.planOperation(a, "uninstall", fresh()).status',
  '    if (out.uninstallPlan === "planned" && id !== "windows-terminal") { out.uninstall = slim(await L.applyOperation(a, "uninstall", fresh(), {})); out.removed = view(await a.detect(fresh())) }',
  '  } else {',
  '    out.bad = slim(await L.applyOperation(a, "install", ctx, { version: badVersion }))',
  '    out.after = view(await a.detect(fresh()))',
  '  }',
  '} catch (e) { out.error = String(e?.stack ?? e) }',
  'console.log(JSON.stringify(out))',
].join("\n")

// expect: { version, needNode, installs, badVersion } where installs=false means install is the
// person's step and badVersion is one no route publishes (gemini-cli really published 0.0.1).
export async function liveCase(ctx, target, id, { version, needNode = false, installs = true, badVersion = "0.0.1" }) {
  const { pickGuest } = await import("../helpers/lab.mjs")
  const { stage } = await import("./guest-run.mjs")
  const { lockGuestWait } = await import("./guest-run.mjs")
  const guest = pickGuest(target.guest)
  if (!guest) return ctx.inconclusive("no registered guest named " + target.guest)
  if (guest.os !== "windows") return ctx.inconclusive("the task-45 live runs target the Windows guest")
  const lock = await lockGuestWait(guest.name, id)
  if (!lock.held) return ctx.inconclusive("guest " + guest.name + " stayed locked (" + lock.file + ")")
  try {
    const g = await stage(ctx, guest, { driver: LIVE_DRIVER })
    if (!g) return
    const r = await g.run([g.url("app") + "/", target.variant, id, version, needNode ? "yes" : "no", badVersion])
    const out = r.out ?? {}
    ctx.check("driver-reported", r.out !== null && !out.error, out.error ?? r.stderr)
    // Node comes first in both variants, so a failure's refusal is the version pin and never a missing npm.
    if (needNode) ctx.check("node-prerequisite", out.node?.status === "changed" || out.node?.status === "satisfied", out.node)
    if (target.variant === "happy") {
      if (installs) ctx.check("installed-pinned-version", ["changed", "satisfied"].includes(out.install?.status) && out.after?.installed === true && (id === "windows-terminal" || out.after?.version === version), { install: out.install, after: out.after })
      else ctx.check("install-is-persons-step", out.install?.status === "needs-consent" && out.after?.installed === out.before?.installed, { install: out.install, before: out.before, after: out.after })
      if (out.uninstall) ctx.check("uninstall-removes", out.uninstall.status === "changed" && out.removed?.installed === false, { uninstall: out.uninstall, removed: out.removed })
    } else {
      ctx.check("unpinned-version-installs", out.bad?.status === "changed", out.bad)
      ctx.check("unpinned-version-refused-machine-unchanged", out.bad?.status !== "changed" && out.after?.installed === out.before?.installed && out.after?.version === out.before?.version, { bad: out.bad, before: out.before, after: out.after })
      ctx.expectFail(["unpinned-version-installs"])
    }
  } finally { lock.release() }
}


