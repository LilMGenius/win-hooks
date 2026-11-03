// Task 41: the measurements behind the native-language and window-shell decision, taken on a guest
// restored from its base snapshot. The host builds the Node single-executable agenv, the Rust floor
// binary (bench/native-floor), a Tauri v2 window (bench/shell-tauri, Windows) and stages an
// Electron 45 baseline (bench/shell-electron); the guest runs bench/measure.mjs under the pinned
// Node, which only times. Happy requires every figure to be sampled on the guest. The failure variant
// drops the guest's report: the decision must refuse to adopt anything without it.
import { existsSync, mkdirSync, readFileSync, readdirSync } from "node:fs"
import os from "node:os"
import path from "node:path"
import { ROOT } from "../helpers/harness.mjs"

export const name = "architecture-evidence"
export const tier = "F"

const MEASURE = path.join(ROOT, "bench", "measure.mjs")
const json = (t) => { try { return JSON.parse(t) } catch { return null } }
const downloads = () => process.env.AGENV_NODE_DOWNLOADS ?? path.join(os.tmpdir(), "agenv-node-dist")
export const ARTIFACTS = () => process.env.AGENV_MEASURE_ARTIFACTS ?? "C:\\agenv-lab\\measure.local"

// The decision rule: a port or shell is adopted only for a requirement a measurement shows unmet,
// and never from a report that lacks a guest.
export function decideArchitecture(reports, requirements) {
  const missing = ["windows", "linux"].filter((os) => !reports.some((r) => r.guestOs === os))
  if (missing.length) return { adopt: [], blocked: "no guest measurement for " + missing.join(", "), keep: ["node-sea", "browser-window"] }
  const unmet = []
  for (const r of reports) {
    if (r.engine.sea.warmStartMs.median > requirements.warmStartMs) unmet.push(r.guestOs + ": warm start " + r.engine.sea.warmStartMs.median + " ms over " + requirements.warmStartMs)
    if (r.engine.sea.coldStartMs.median > requirements.coldStartMs) unmet.push(r.guestOs + ": cold start " + r.engine.sea.coldStartMs.median + " ms over " + requirements.coldStartMs)
    if (r.artifacts.agenv.bytes > requirements.downloadBytes) unmet.push(r.guestOs + ": binary " + r.artifacts.agenv.bytes + " bytes over " + requirements.downloadBytes)
  }
  return { adopt: unmet.length ? ["rust-engine-port"] : [], unmet, keep: unmet.length ? ["browser-window"] : ["node-sea", "browser-window"] }
}

export async function happy(ctx) {
  ctx.notRun("guest-measurements", "tier F checks the rule and that the harness parses; run with --live agenv-win11-eval and --live agenv-ubuntu-lts for the measurements")
  const usage = await ctx.run(process.execPath, [MEASURE], { expectExit: 2 })
  ctx.check("harness-refuses-missing-inputs", usage.record.exit === 2 && usage.stderr.toString().includes("--agenv is required"), { exit: usage.record.exit })
  const sample = (os, warm) => ({ guestOs: os, engine: { sea: { warmStartMs: { median: warm }, coldStartMs: { median: 900 } } }, artifacts: { agenv: { bytes: 1e8 } } })
  const req = { warmStartMs: 500, coldStartMs: 3000, downloadBytes: 2e8 }
  ctx.check("met-requirements-keep-node", decideArchitecture([sample("windows", 120), sample("linux", 90)], req).adopt.length === 0, null)
  ctx.check("unmet-requirement-names-port", decideArchitecture([sample("windows", 900), sample("linux", 90)], req).adopt.includes("rust-engine-port"), null)
}

export async function failure(ctx) {
  ctx.expectFail(["adopted-without-guest"])
  const usage = await ctx.run(process.execPath, [MEASURE, "--agenv", "x"], { expectExit: 2 })
  ctx.check("harness-names-the-missing-input", usage.stderr.toString().includes("--payload is required"), null)
  const one = { guestOs: "windows", engine: { sea: { warmStartMs: { median: 900 }, coldStartMs: { median: 900 } } }, artifacts: { agenv: { bytes: 1e8 } } }
  const d = decideArchitecture([one], { warmStartMs: 500, coldStartMs: 3000, downloadBytes: 2e8 })
  ctx.check("missing-guest-blocks-adoption", Boolean(d.blocked) && d.adopt.length === 0, d)
  ctx.check("adopted-without-guest", d.adopt.length > 0, d)
}

export async function live(ctx, target) {
  const { guestRun, lab, pickGuest, restoreGuest } = await import("../helpers/lab.mjs")
  const guest = pickGuest(target.guest)
  if (!guest) return ctx.inconclusive("no registered guest named " + target.guest)
  const win = guest.os === "windows"
  const a = ARTIFACTS()
  const t = win ? "win-x64" : "linux-x64"
  const need = {
    agenv: path.join(a, "native", t, win ? "agenv.exe" : "agenv"),
    payload: path.join(a, "native", "work-" + t, "payload.json"),
    floor: win ? path.join(a, "floor-target", "release", "agenv-floor.exe") : path.join(a, "floor-target", "x86_64-unknown-linux-musl", "release", "agenv-floor"),
    electron: path.join(a, win ? "electron-win32-x64" : "electron-linux-x64"),
    node: path.join(downloads(), "extracted", win ? "node-v26.13.0-win-x64/node.exe" : "node-v26.13.0-linux-x64/bin/node"),
    ...(win ? { tauri: path.join(a, "tauri-target", "release", "agenv-shell-tauri.exe") } : {}),
  }
  const absent = Object.entries(need).filter(([, p]) => !existsSync(p)).map(([k]) => k)
  if (absent.length) return ctx.inconclusive("artifacts not staged under " + a + ": " + absent.join(", "))
  if (!(await restoreGuest(ctx, guest))) return
  const base = win ? "C:\\agenv-measure" : "/var/tmp/agenv-measure"
  const join = (...p) => (win ? p.join("\\") : p.join("/"))
  const dest = Object.fromEntries(Object.entries(need).map(([k, p]) => [k, join(base, k === "electron" ? "electron" : path.basename(p))]))
  dest.measure = join(base, "measure.mjs")
  for (const [k, p] of [...Object.entries(need), ["measure", MEASURE]]) {
    const pushed = await lab(ctx, ["push", "--name", guest.name, "--src", p, "--dest", dest[k]], { timeoutMs: 1_800_000 })
    ctx.check("pushed-" + k, pushed.record.exit === 0, { dest: dest[k] })
  }
  if (!win) {
    await guestRun(ctx, guest, ["/bin/chmod", "0755", dest.agenv, dest.floor, dest.node, join(dest.electron, "electron"), join(dest.electron, "chrome-sandbox")])
    // The base image ships without a package index, so it is fetched before the install.
    await guestRun(ctx, guest, ["/usr/bin/sudo", "-n", "/usr/bin/apt-get", "update", "-q"], { timeoutMs: 600_000 })
    const libs = await guestRun(ctx, guest, ["/usr/bin/sudo", "-n", "/usr/bin/env", "DEBIAN_FRONTEND=noninteractive", "/usr/bin/apt-get", "install", "-y", "-q", "libatomic1", "libgtk-3-0t64", "libnss3", "libasound2t64", "libgbm1", "xvfb"], { timeoutMs: 1_200_000 })
    // A packaged Electron app on Linux ships chrome-sandbox setuid root; its .deb does this on install.
    const sandbox = await guestRun(ctx, guest, ["/usr/bin/sudo", "-n", "/bin/sh", "-c", "chown root:root \"$1\" && chmod 4755 \"$1\"", "sh", join(dest.electron, "chrome-sandbox")])
    ctx.check("electron-sandbox-installed", sandbox?.exit === 0, { exit: sandbox?.exit })
    ctx.check("linux-window-prerequisites", libs?.exit === 0, { exit: libs?.exit, timedOut: libs?.timedOut, stderr: String(libs?.stderr ?? "").slice(-300) })
  }
  const args = [dest.measure, "--agenv", dest.agenv, "--payload", dest.payload, "--floor", dest.floor, "--electron", dest.electron, "--runs", String(ctx.params.runs ?? 10), "--out", join(base, "report.json"), ...(win ? ["--tauri", dest.tauri] : [])]
  // Windows runs in the guest's signed-in desktop session (lab's autologon); Linux gets a virtual display.
  let r
  if (win) {
    // A window needs the signed-in desktop session; PowerShell Direct runs without one, so an
    // interactive scheduled task starts the harness there and the run waits for its exit file.
    const q = (s) => "'" + String(s).replaceAll("'", "''") + "'"
    const script = ["$ErrorActionPreference = 'Stop'", "& " + q(dest.node) + " " + args.map(q).join(" ") + " *> " + q(join(base, "measure.log")), "Set-Content -LiteralPath " + q(join(base, "measure.exit")) + " -Value $LASTEXITCODE"].join("\n")
    const ps = "C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe"
    await guestRun(ctx, guest, [ps, "-NoProfile", "-Command", "Set-Content -LiteralPath " + q(join(base, "run.ps1")) + " -Value " + q(script)])
    const tr = ps + " -NoProfile -WindowStyle Hidden -ExecutionPolicy Bypass -File " + join(base, "run.ps1")
    const made = await guestRun(ctx, guest, ["C:\\Windows\\System32\\schtasks.exe", "/Create", "/TN", "agenv-measure", "/TR", tr, "/SC", "ONCE", "/ST", "23:59", "/IT", "/F"])
    const ran = await guestRun(ctx, guest, ["C:\\Windows\\System32\\schtasks.exe", "/Run", "/TN", "agenv-measure"])
    const waited = await guestRun(ctx, guest, [ps, "-NoProfile", "-Command", "foreach ($i in 1..1500) { if (Test-Path " + q(join(base, "measure.exit")) + ") { break }; Start-Sleep 2 }; $c = Get-Content " + q(join(base, "measure.exit")) + " -ErrorAction SilentlyContinue; Get-Content " + q(join(base, "measure.log")) + " -Tail 40 -ErrorAction SilentlyContinue; if ($c -eq '0') { exit 0 } else { exit 1 }"], { timeoutMs: 3_200_000 })
    await guestRun(ctx, guest, ["C:\\Windows\\System32\\schtasks.exe", "/Delete", "/TN", "agenv-measure", "/F"])
    ctx.check("ran-in-desktop-session", made?.exit === 0 && ran?.exit === 0, { create: made?.exit, run: ran?.exit, stderr: String(made?.stderr ?? "").slice(-200) })
    r = waited
  } else r = await guestRun(ctx, guest, ["/usr/bin/xvfb-run", "-a", "-s", "-screen 0 1280x800x24", dest.node, ...args], { timeoutMs: 3_000_000 })
  ctx.check("guest-measured", r?.exit === 0 && r?.timedOut === false, { exit: r?.exit, timedOut: r?.timedOut, stdout: String(r?.stdout ?? "").slice(-1500), stderr: String(r?.stderr ?? "").slice(-600) })
  const out = ctx.params.reports ? path.resolve(ctx.params.reports) : ctx.tmp("reports")
  mkdirSync(out, { recursive: true })
  await lab(ctx, ["collect", "--name", guest.name, "--path", join(base, "report.json"), "--dest", out])
  const report = json(existsSync(path.join(out, "report.json")) ? readFileSync(path.join(out, "report.json"), "utf8") : "null")
  ctx.check("report-sampled", Boolean(report) && report.engine?.sea?.coldStartMs?.n >= 2 && report.engine?.floor?.warmStartMs?.n >= 2 && Object.keys(report.shell ?? {}).length >= 1, report ? { artifacts: report.artifacts, shells: Object.keys(report.shell) } : null)
  if (!win) ctx.notRun("tauri-on-linux", "the Tauri prototype is built for Windows here; a Linux build needs WebKitGTK development headers this host cannot provide, so only Electron is measured on Linux")
}
