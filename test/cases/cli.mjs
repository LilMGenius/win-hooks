// Task 18's CLI as a repeatable case, run as a person would run it. Happy loads a disposable
// profile onto a disposable home: the plan asks for approval, the approved plan applies, and a
// second run has nothing to do. Failure passes a malformed flag, names no profile and declines
// the plan by approving another digest: each must exit with its documented code and leave the
// home exactly as it was.
import { createHash } from "node:crypto"
import { mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs"
import path from "node:path"
import { ROOT } from "../helpers/harness.mjs"

export const name = "cli"
export const tier = "F"

const put = (root, rel, text) => { mkdirSync(path.dirname(path.join(root, rel)), { recursive: true }); writeFileSync(path.join(root, rel), text) }
const digest = (root) => { const h = createHash("sha256"); const walk = (d) => { for (const e of readdirSync(d, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) { const f = path.join(d, e.name); h.update(f); if (e.isDirectory()) walk(f); else h.update(readFileSync(f)) } }; walk(root); return h.digest("hex") }

function setup(ctx) {
  const home = ctx.tmp("home")
  const dataRoot = ctx.tmp("data")
  put(dataRoot, "manifest.json", JSON.stringify({ files: [{ repo: "configs/tool/settings.json", live: "{HOME}/.tool/settings.json", rewritePaths: true }], dirs: [] }))
  put(dataRoot, "configs/tool/settings.json", '{"cache":"{{HOME_FS}}/.tool/cache"}')
  put(home, ".tool/settings.json", '{"cache":"old"}')
  const env = { ...ctx.env(), HOME: home, USERPROFILE: home, AGENV_STATE_ROOT: path.join(ctx.tmp("state"), "s") }
  delete env.AGENV_DATA_ROOT
  const cli = async (...args) => {
    const r = await ctx.run(process.execPath, [path.join(ROOT, "bin", "agenv.mjs"), ...args], { env, timeoutMs: 120_000, expectExit: "any" })
    let json = null
    try { json = JSON.parse(r.stdout.toString()) } catch {}
    return { exit: r.record.exit, json }
  }
  return { home, dataRoot, cli }
}

export async function happy(ctx) {
  const { home, dataRoot, cli } = setup(ctx)
  const plan = await cli("load", "--data-root", dataRoot, "--json")
  ctx.check("plan-asks-approval", plan.exit === 3 && plan.json?.plan?.actions?.length === 1, { exit: plan.exit })
  const applied = await cli("load", "--data-root", dataRoot, "--approve", plan.json.plan.digest, "--json")
  ctx.check("approved-plan-applies", applied.exit === 0 && readFileSync(path.join(home, ".tool", "settings.json"), "utf8").includes(".tool/cache"), { exit: applied.exit })
  ctx.check("same-action-identity", JSON.stringify(applied.json?.results?.map((r) => r.actionId)) === JSON.stringify(plan.json.plan.actions.map((a) => a.actionId)), null)
  const again = await cli("load", "--data-root", dataRoot, "--json")
  ctx.check("second-run-noop", again.exit === 0 && again.json?.plan?.actions?.length === 0, { exit: again.exit })
  const doctor = await cli("doctor", "--data-root", dataRoot, "--json")
  ctx.check("doctor-shared-shape", [0, 5].includes(doctor.exit) && doctor.json?.command === "doctor", { exit: doctor.exit })
}

export async function failure(ctx) {
  const { home, dataRoot, cli } = setup(ctx)
  const before = digest(home)
  const malformed = await cli("load", "--data-rot", dataRoot)
  ctx.check("malformed-flag-exits-2", malformed.exit === 2, { exit: malformed.exit })
  const missing = await cli("load", "--json")
  ctx.check("missing-profile-exits-2", missing.exit === 2, { exit: missing.exit })
  const declined = await cli("load", "--data-root", dataRoot, "--approve", "0".repeat(64), "--json")
  ctx.check("declined-consent-exits-3", declined.exit === 3, { exit: declined.exit })
  ctx.check("declined-plan-applied", declined.json?.results?.length > 0, null)
  ctx.check("home-unchanged", digest(home) === before, null)
  ctx.expectFail(["declined-plan-applied"])
}

// Tier G: the same commands on a clean Windows guest restored from its base snapshot. The
// host stages the package (bin, src, schemas, adapters and its runtime dependencies) and an
// official Node zip whose sha256 is pinned below, then in the guest: a saved profile loads,
// approval applies it, a second load has nothing to do and doctor passes (arcadia 022ab1d);
// and a setting saved from the guest's own home survives deletion and a load (9a6a5df).
const NODE = { version: "v22.11.0", file: "node-v22.11.0-win-x64.zip", sha256: "905373a059aecaf7f48c1ce10ffbd5334457ca00f678747f19db5ea7d256c236" }
const POWERSHELL = "C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe"
const psText = (text) => [POWERSHELL, "-NoProfile", "-NonInteractive", "-EncodedCommand", Buffer.from(text, "utf16le").toString("base64")]

export async function live(ctx, target) {
  const { pickGuest, restoreGuest, guestRun, lab } = await import("../helpers/lab.mjs")
  const { download } = await import("../../src/download.mjs")
  const { cpSync, mkdtempSync } = await import("node:fs")
  const os = await import("node:os")
  const guest = pickGuest(target.guest)
  if (!guest || guest.os !== "windows") return ctx.inconclusive("no registered Windows guest named " + target.guest)
  const cache = path.join(os.tmpdir(), "agenv-node-cache")
  let zip
  try { zip = await download({ url: "https://nodejs.org/dist/" + NODE.version + "/" + NODE.file, sha256: NODE.sha256, cacheDir: cache }) }
  catch (e) { return ctx.inconclusive("could not fetch the pinned Node zip: " + e.code) }
  const stage = ctx.tmp("stage")
  const app = path.join(stage, "app")
  for (const part of ["bin", "src", "schemas", "adapters", "node_modules", "package.json"]) cpSync(path.join(ROOT, part), path.join(app, part), { recursive: true })
  const profile = path.join(stage, "profile")
  put(profile, "manifest.json", JSON.stringify({ files: [{ repo: "configs/tool/settings.json", live: "{HOME}/.tool/settings.json", rewritePaths: true }], dirs: [] }))
  put(profile, "configs/tool/settings.json", '{"cache":"{{HOME_FS}}/.tool/cache"}')
  if (!(await restoreGuest(ctx, guest))) return
  const base = "C:\\agenv-run"
  for (const [src, dest] of [[zip.path, base + "\\node.zip"], [app, base + "\\app"], [profile, base + "\\profile"]]) {
    const pushed = await lab(ctx, ["push", "--name", guest.name, "--src", src, "--dest", dest], { timeoutMs: 600_000 })
    // lab push reports a sha256 for a file and none for a directory; a directory's contents are
    // proven by the guest running the package it carries.
    ctx.check("pushed-" + path.basename(dest), pushed.record.exit === 0 && pushed.json?.dest === dest && (pushed.json?.sha256 ? true : src !== zip.path), pushed.json)
  }
  const expanded = await guestRun(ctx, guest, psText("Expand-Archive -LiteralPath " + base + "\\node.zip -DestinationPath " + base + "\\node -Force; 'ok'"))
  ctx.check("node-expanded", expanded?.exit === 0, { exit: expanded?.exit })
  const nodeExe = base + "\\node\\node-" + NODE.version + "-win-x64\\node.exe"
  const agenv = async (...args) => {
    const r = await guestRun(ctx, guest, [nodeExe, base + "\\app\\bin\\agenv.mjs", ...args, "--json", "--state-root", base + "\\state"])
    let json = null
    try { json = JSON.parse(r?.stdout ?? "") } catch {}
    return { exit: r?.exit, json }
  }
  const plan = await agenv("load", "--data-root", base + "\\profile")
  ctx.check("guest-plan-asks-approval", plan.exit === 3 && plan.json?.plan?.actions?.length === 1, { exit: plan.exit })
  const applied = await agenv("load", "--data-root", base + "\\profile", "--approve", plan.json?.plan?.digest ?? "")
  ctx.check("guest-load-applies", applied.exit === 0, { exit: applied.exit, results: applied.json?.results })
  const content = await guestRun(ctx, guest, psText("Get-Content -Raw (Join-Path $env:USERPROFILE '.tool\\settings.json')"))
  ctx.check("guest-file-restored", /\.tool\/cache/.test(content?.stdout ?? "") && !/\{\{HOME/.test(content?.stdout ?? ""), { stdout: (content?.stdout ?? "").slice(0, 200) })
  const again = await agenv("load", "--data-root", base + "\\profile")
  ctx.check("guest-second-load-noop", again.exit === 0 && again.json?.plan?.actions?.length === 0, { exit: again.exit })
  const doctor = await agenv("doctor", "--data-root", base + "\\profile")
  ctx.check("guest-doctor-passes", doctor.exit === 0 && doctor.json?.status === "satisfied", { exit: doctor.exit, problems: doctor.json?.signing })
  const seeded = await guestRun(ctx, guest, psText("New-Item -ItemType Directory -Force (Join-Path $env:USERPROFILE '.tool') | Out-Null; Set-Content -LiteralPath (Join-Path $env:USERPROFILE '.tool\\settings.json') -Value ('{\"cache\":\"' + ($env:USERPROFILE -replace '\\\\','/') + '/mine\"}') -NoNewline; New-Item -ItemType Directory -Force " + base + "\\saved | Out-Null; Copy-Item " + base + "\\profile\\manifest.json " + base + "\\saved\\manifest.json; 'ok'"))
  ctx.check("guest-setting-written", seeded?.exit === 0, { exit: seeded?.exit })
  const preview = await agenv("save", "--data-root", base + "\\saved")
  const saved = await agenv("save", "--data-root", base + "\\saved", "--approve", preview.json?.preview?.digest ?? "")
  ctx.check("guest-save-writes", preview.exit === 3 && saved.exit === 0, { preview: preview.exit, saved: saved.exit })
  await guestRun(ctx, guest, psText("Remove-Item -LiteralPath (Join-Path $env:USERPROFILE '.tool\\settings.json'); 'ok'"))
  const replan = await agenv("load", "--data-root", base + "\\saved")
  const reload = await agenv("load", "--data-root", base + "\\saved", "--approve", replan.json?.plan?.digest ?? "")
  const back = await guestRun(ctx, guest, psText("Get-Content -Raw (Join-Path $env:USERPROFILE '.tool\\settings.json')"))
  ctx.check("guest-setting-survives-save-and-load", reload.exit === 0 && /\/mine"/.test(back?.stdout ?? ""), { exit: reload.exit, stdout: (back?.stdout ?? "").slice(0, 200) })
}

