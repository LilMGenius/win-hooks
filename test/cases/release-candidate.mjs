// Task 39 (draft): a checkout-free release candidate as scripts/release-candidate.mjs assembles it,
// for this host's target only. Happy assembles into a temp folder, verifies every digest and runs the
// smoke: the binary reports its payload verified and serves the window's page with its policy. The
// failure variant changes one byte of the binary after assembly: verification must name the file and
// the smoke must never start the changed binary. Clean-guest install and launch come with task 39's
// live run; nothing here tags, uploads or publishes.
import os from "node:os"
import path from "node:path"
import { appendFileSync, readFileSync } from "node:fs"
import { ROOT } from "../helpers/harness.mjs"
import { hostTarget } from "../../scripts/build-native.mjs"

export const name = "release-candidate"
export const tier = "F"

const RC = path.join(ROOT, "scripts", "release-candidate.mjs")
const downloads = () => process.env.AGENV_NODE_DOWNLOADS ?? path.join(os.tmpdir(), "agenv-node-dist")
const json = (t) => { try { return JSON.parse(t) } catch { return null } }

async function assemble(ctx) {
  const target = hostTarget()
  if (!target) { ctx.inconclusive("no pinned runtime for this host"); return null }
  const r = await ctx.run(process.execPath, [RC, "assemble", "--out", ctx.tmp("dist"), "--targets", target, "--downloads", downloads()], { timeoutMs: 600_000, expectExit: "any", inheritHome: true })
  const out = json(r.stdout.toString("utf8"))
  if (out?.status === "blocked") { ctx.inconclusive("assembly blocked: " + JSON.stringify(out.blocked)); return null }
  ctx.check("assembled", r.record.exit === 0 && out?.status === "assembled" && out.artifacts.some((a) => a.startsWith(target + "/")), { exit: r.record.exit, status: out?.status, artifacts: out?.artifacts, problems: out?.problems })
  ctx.check("unpublished-manifest", out?.dir ? json(readFileSync(path.join(out.dir, "manifest.json"), "utf8"))?.published === false : false, null)
  return out?.status === "assembled" ? out : null
}

const verify = (ctx, dir) => ctx.run(process.execPath, [RC, "verify", "--dir", dir, "--smoke"], { timeoutMs: 180_000, expectExit: "any" })

export async function happy(ctx) {
  const rc = await assemble(ctx)
  if (!rc) return
  const r = await verify(ctx, rc.dir)
  const out = json(r.stdout.toString("utf8"))
  ctx.check("digests-verified", out?.status === "verified" && out.problems.length === 0, { problems: out?.problems })
  ctx.check("binary-runs-checkout-free", out?.smoke?.info?.verified === true && !String(out?.smoke?.info?.applicationRoot ?? "").startsWith(ROOT), { info: out?.smoke?.info })
  ctx.check("window-page-served", out?.smoke?.page?.status === 200 && out.smoke.page.html && out.smoke.page.csp, out?.smoke?.page ?? null)
  ctx.check("verify-exit-0", r.record.exit === 0, { exit: r.record.exit })
}

export async function failure(ctx) {
  const rc = await assemble(ctx)
  if (!rc) return
  ctx.expectFail(["changed-binary-verified", "changed-binary-started"])
  const bin = rc.artifacts.find((a) => a.startsWith(hostTarget() + "/"))
  appendFileSync(path.join(rc.dir, bin), Buffer.from([0]))
  const r = await verify(ctx, rc.dir)
  const out = json(r.stdout.toString("utf8"))
  ctx.check("changed-binary-named", r.record.exit === 1 && (out?.problems ?? []).some((p) => p.startsWith(bin + ": sha256")), { exit: r.record.exit, problems: out?.problems })
  ctx.check("changed-binary-verified", out?.status === "verified", { status: out?.status })
  ctx.check("changed-binary-started", Boolean(out?.smoke), { smoke: out?.smoke ?? null })
}


// Tier G (task 39): two candidates, the older one assembled at the parent commit, are pushed into a
// guest restored from its base snapshot, where no Node, Git or checkout exists. Happy installs the
// older one with the candidate's own installer, starts it, updates to the newer one, starts it again
// and confirms the window serves its page; failure changes one byte of the newer binary, and its
// installer must refuse it and leave the older install running.
async function candidatePair(ctx, target) {
  const out = ctx.tmp("pair")
  const rcs = []
  for (const ref of ["HEAD~1", "HEAD"]) {
    const r = await ctx.run(process.execPath, [RC, "assemble", "--out", out, "--ref", ref, "--targets", target, "--downloads", downloads()], { timeoutMs: 900_000, expectExit: "any", inheritHome: true })
    const o = json(r.stdout.toString("utf8"))
    ctx.check("assembled-" + ref, r.record.exit === 0 && o?.status === "assembled", { exit: r.record.exit, commit: o?.commit, problems: o?.problems, blocked: o?.blocked })
    if (o?.status !== "assembled") return null
    rcs.push(o)
  }
  return rcs
}

export async function live(ctx, target) {
  const { guestRun, lab, pickGuest, restoreGuest } = await import("../helpers/lab.mjs")
  const guest = pickGuest(target.guest)
  if (!guest) return ctx.inconclusive("no registered guest named " + target.guest)
  const win = guest.os === "windows"
  const rcTarget = win ? "win-x64" : "linux-x64"
  const pair = await candidatePair(ctx, rcTarget)
  if (!pair) return
  const [older, newer] = pair
  if (target.variant === "failure") {
    ctx.expectFail(["tampered-installed", "older-install-replaced"])
    appendFileSync(path.join(newer.dir, rcTarget, win ? "agenv.exe" : "agenv"), Buffer.from([0]))
  }
  if (!(await restoreGuest(ctx, guest))) return
  const base = win ? "C:\\agenv-rc" : "/var/tmp/agenv-rc"
  const join = (...p) => (win ? p.join("\\") : p.join("/"))
  const dirs = [join(base, "older"), join(base, "newer")]
  for (const [i, rc] of [older, newer].entries()) {
    const pushed = await lab(ctx, ["push", "--name", guest.name, "--src", rc.dir, "--dest", dirs[i]], { timeoutMs: 900_000 })
    ctx.check("pushed-candidate-" + i, pushed.record.exit === 0, { dest: dirs[i] })
  }
  const PS = "C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe"
  const install = (dir) => (win
    ? guestRun(ctx, guest, [PS, "-NoProfile", "-ExecutionPolicy", "Bypass", "-File", join(dir, "install.ps1")], { timeoutMs: 300_000 })
    : guestRun(ctx, guest, ["/bin/sh", join(dir, "install.sh")], { timeoutMs: 300_000 }))
  const installed = win ? "%LOCALAPPDATA%" : "$HOME"
  // install.sh's default target in the lab guest user's home (lab/registry.mjs user agenv).
  const exe = win ? null : ["", "home", guest.user ?? "agenv", ".local", "bin", "agenv"].join("/")
  const info = async () => {
    const r = win
      ? await guestRun(ctx, guest, [PS, "-NoProfile", "-Command", "& (Join-Path $env:LOCALAPPDATA 'Programs\\agenv\\agenv.exe') --native-info"], { timeoutMs: 120_000 })
      : await guestRun(ctx, guest, [exe, "--native-info"], { timeoutMs: 120_000 })
    return { exit: r?.exit, info: json(String(r?.stdout ?? "")), stderr: String(r?.stderr ?? "").slice(-300) }
  }
  if (!win) for (const lib of json(readFileSync(path.join(older.dir, "manifest.json"), "utf8"))?.artifacts?.find((a) => a.target === rcTarget)?.osPrerequisites ?? []) {
    const r = await guestRun(ctx, guest, ["/usr/bin/sudo", "-n", "/usr/bin/env", "DEBIAN_FRONTEND=noninteractive", "/usr/bin/apt-get", "install", "-y", "-q", lib.install.apt], { timeoutMs: 600_000 })
    ctx.check("os-prerequisite-" + lib.id, r?.exit === 0, { exit: r?.exit, timedOut: r?.timedOut })
  }
  const noNode = win ? await guestRun(ctx, guest, [PS, "-NoProfile", "-Command", "if (Get-Command node,git -ErrorAction SilentlyContinue) { 'found' } else { 'absent' }"]) : await guestRun(ctx, guest, ["/bin/sh", "-c", "command -v node git || echo absent"])
  ctx.check("guest-has-no-node-or-git", String(noNode?.stdout ?? "").trim() === "absent", { stdout: String(noNode?.stdout ?? "").trim() })

  const first = await install(dirs[0])
  const a = await info()
  ctx.check("older-installed-and-runs", first?.exit === 0 && a.exit === 0 && a.info?.commit === older.commit && a.info?.verified === true, { installer: first?.exit, stderr: String(first?.stderr ?? "").slice(-300), commit: a.info?.commit, expected: older.commit, where: installed })
  const second = await install(dirs[1])
  const b = await info()
  if (target.variant === "failure") {
    ctx.check("tampered-refused", second?.exit === 5 && /does not match/.test(String(second?.stderr ?? "")), { exit: second?.exit, stderr: String(second?.stderr ?? "").slice(-300) })
    ctx.check("tampered-installed", second?.exit === 0, { exit: second?.exit })
    ctx.check("older-still-runs", b.exit === 0 && b.info?.commit === older.commit, { commit: b.info?.commit })
    ctx.check("older-install-replaced", b.info?.commit !== older.commit, { commit: b.info?.commit })
    return
  }
  ctx.check("updated-to-newer-and-runs", second?.exit === 0 && b.exit === 0 && b.info?.commit === newer.commit && b.info?.payloadDigest !== a.info?.payloadDigest, { installer: second?.exit, commit: b.info?.commit, expected: newer.commit })
  const uiCmd = win
    ? [PS, "-NoProfile", "-Command", "$p = Start-Process -FilePath (Join-Path $env:LOCALAPPDATA 'Programs\\agenv\\agenv.exe') -ArgumentList 'ui','--no-open' -RedirectStandardOutput (Join-Path $env:TEMP 'agenv-ui.txt') -PassThru -WindowStyle Hidden; $u = $null; foreach ($i in 1..60) { Start-Sleep -Milliseconds 500; $t = Get-Content -Raw (Join-Path $env:TEMP 'agenv-ui.txt') -ErrorAction SilentlyContinue; if ($t -match 'running at (http://127\\.0\\.0\\.1:\\d+)/') { $u = $Matches[1]; break } }; if (-not $u) { 'no-url'; Stop-Process -Id $p.Id -Force; exit 1 }; $r = Invoke-WebRequest -UseBasicParsing $u/; Stop-Process -Id $p.Id -Force; [string]$r.StatusCode + ' ' + [bool]($r.Content -match '<title>agenv</title>') + ' ' + [bool]$r.Headers['Content-Security-Policy']"]
    : ["/bin/sh", "-c", "out=$(mktemp); \"$1\" ui --no-open > \"$out\" 2>&1 & pid=$!; for i in $(seq 60); do u=$(grep -o 'http://127.0.0.1:[0-9]*' \"$out\" | head -1); [ -n \"$u\" ] && break; sleep 0.5; done; [ -z \"$u\" ] && { echo no-url; kill $pid; exit 1; }; h=$(curl -s -D - \"$u/\" -o \"$out.body\"); kill $pid; code=$(printf '%s' \"$h\" | head -1 | cut -d' ' -f2); t=$(grep -c '<title>agenv</title>' \"$out.body\"); c=$(printf '%s' \"$h\" | grep -ci '^content-security-policy'); echo \"$code $t $c\"", "sh", exe]
  const page = await guestRun(ctx, guest, uiCmd, { timeoutMs: 120_000 })
  const words = String(page?.stdout ?? "").trim().split(/\s+/)
  ctx.check("window-served-after-update", page?.exit === 0 && words[0] === "200" && ["True", "1"].includes(words[1]) && ["True", "1"].includes(words[2]), { exit: page?.exit, stdout: String(page?.stdout ?? "").trim() })
}

