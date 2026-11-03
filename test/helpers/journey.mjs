// The final wave's guest journeys (plan F3): each journey-<name> case restores a clean guest from
// its base snapshot, installs agenv from a release-candidate folder with the folder's own installer
// (no Node, Git or checkout in the guest), runs the journey with the installed binary in the guest
// user's real home, and checks the files, processes and next-launch resolution it names. A macOS
// guest is inconclusive: macOS may only be virtualized on Apple hardware, and this lab is Hyper-V
// on Windows. Captures are the guest's display as Hyper-V renders it, 1024x768 JPEG.
import { createHash } from "node:crypto"
import { existsSync, mkdirSync, readFileSync } from "node:fs"
import os from "node:os"
import path from "node:path"
import { ROOT } from "./harness.mjs"
import { guestRun, lab, pickGuest, restoreGuest } from "./lab.mjs"

const RC = path.join(ROOT, "scripts", "release-candidate.mjs")
const PS = "C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe"
const json = (t) => { try { return JSON.parse(t) } catch { return null } }
export const MACOS_REASON = "macOS may only be virtualized on Apple hardware under Apple's license, and this lab is Hyper-V on a Windows host; no macOS guest exists, so the macOS cell stays unverified"
const b64 = (s) => Buffer.from(s).toString("base64")
const psq = (s) => "'" + String(s).replaceAll("'", "''") + "'"
const shq = (s) => "'" + String(s).replaceAll("'", "'\\''") + "'"

// A candidate folder for a commit, assembled once and reused while its digests verify.
export async function candidate(ctx, ref = "HEAD") {
  const cache = process.env.AGENV_RC_CACHE ?? path.join(os.tmpdir(), "agenv-rc-cache")
  mkdirSync(cache, { recursive: true })
  const rev = await ctx.run("git", ["-C", ROOT, "rev-parse", "--verify", ref + "^{commit}"])
  const commit = rev.stdout.toString().trim()
  const dir = path.join(cache, "rc-" + commit.slice(0, 12))
  if (existsSync(dir)) {
    const v = await ctx.run(process.execPath, [RC, "verify", "--dir", dir], { expectExit: "any" })
    if (v.record.exit === 0) return { dir, commit }
  }
  const r = await ctx.run(process.execPath, [RC, "assemble", "--out", cache, "--ref", ref, "--targets", "win-x64,linux-x64", "--downloads", process.env.AGENV_NODE_DOWNLOADS ?? path.join(os.tmpdir(), "agenv-node-dist")], { timeoutMs: 1_200_000, expectExit: "any", inheritHome: true })
  const o = json(r.stdout.toString("utf8"))
  if (o?.status !== "assembled") { ctx.inconclusive("candidate for " + ref + " not assembled: " + JSON.stringify(o?.blocked ?? o?.problems ?? r.stderr.toString().slice(-300))); return null }
  return { dir: o.dir, commit: o.commit }
}

// Restores the guest, installs the candidate and returns the operations a journey needs.
export async function onGuest(ctx, target, { rc } = {}) {
  if (/mac/i.test(target.guest)) { ctx.inconclusive(MACOS_REASON); return null }
  const guest = pickGuest(target.guest)
  if (!guest) { ctx.inconclusive("no registered guest named " + target.guest); return null }
  const built = rc ?? (await candidate(ctx))
  if (!built) return null
  if (!(await restoreGuest(ctx, guest))) return null
  const win = guest.os === "windows"
  const base = win ? "C:\\agenv-journey" : "/var/tmp/agenv-journey"
  const join = (...p) => (win ? p.join("\\") : p.join("/"))
  const run = async (argv, opts) => { const r = await guestRun(ctx, guest, argv, opts); return { exit: r?.exit ?? null, timedOut: r?.timedOut ?? null, stdout: String(r?.stdout ?? ""), stderr: String(r?.stderr ?? "") } }
  const ps = (script, opts) => run([PS, "-NoProfile", "-NonInteractive", "-EncodedCommand", Buffer.from(script, "utf16le").toString("base64")], opts)
  const sh = (script, opts) => run(["/bin/sh", "-c", script], opts)
  const home = (win ? await ps("$env:USERPROFILE") : await sh("printf %s \"$HOME\"")).stdout.trim()
  const exe = win ? join(home, "AppData", "Local", "Programs", "agenv", "agenv.exe") : join(home, ".local", "bin", "agenv")

  const g = { guest, win, home, exe, join, base, run, ps, sh, commit: built.commit, captures: [], transcript: [] }
  g.push = async (src, dest) => { const p = await lab(ctx, ["push", "--name", guest.name, "--src", src, "--dest", dest], { timeoutMs: 1_200_000 }); return p.record.exit === 0 }
  g.install = async (dir) => (win
    ? run([PS, "-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", join(dir, "install.ps1")], { timeoutMs: 600_000 })
    : sh("sh " + shq(join(dir, "install.sh")), { timeoutMs: 600_000 }))
  // A journey step: the installed binary itself with --json, its exit and parsed output.
  g.agenv = async (args, opts) => {
    const r = await run([exe, ...args, "--json"], { timeoutMs: 600_000, ...opts })
    const out = { ...r, json: json(r.stdout.trim()) }
    const tilde = (s) => String(s).replaceAll(home, "~")
    const j = out.json ?? {}
    const facts = [
      j.plan?.actions && "plan " + j.plan.actions.length + " action(s), digest " + String(j.plan.digest).slice(0, 12),
      j.preview?.changes && "preview " + j.preview.changes.length + " change(s), digest " + String(j.preview.digest).slice(0, 12),
      j.results && "results " + j.results.map((x) => x.status).join(", "),
      j.draft && "draft " + j.draft.id + " " + (j.draft.kind ?? "") + ": " + tilde(j.draft.title ?? "").slice(0, 70),
      j.error && "error " + tilde(j.error).slice(0, 100),
    ].filter(Boolean)
    g.transcript.push("$ agenv " + args.map(tilde).join(" ").slice(0, 110), "  exit " + out.exit + "  status " + (j.status ?? "-") + (facts.length ? "  " + facts.join("; ") : ""))
    return out
  }
  g.write = (file, text) => (win
    ? ps("New-Item -ItemType Directory -Force -Path (Split-Path -Parent " + psq(file) + ") | Out-Null; [IO.File]::WriteAllBytes(" + psq(file) + ", [Convert]::FromBase64String(" + psq(b64(text)) + "))")
    : sh("mkdir -p \"$(dirname " + shq(file) + ")\" && printf %s " + shq(b64(text)) + " | base64 -d > " + shq(file)))
  g.read = async (file) => { const r = win ? await ps("if (Test-Path -LiteralPath " + psq(file) + ") { [Convert]::ToBase64String([IO.File]::ReadAllBytes(" + psq(file) + ")) } else { 'ABSENT' }") : await sh("[ -f " + shq(file) + " ] && base64 -w0 " + shq(file) + " || echo ABSENT"); const t = r.stdout.trim(); return t === "ABSENT" ? null : Buffer.from(t, "base64").toString("utf8") }
  // One digest over every file's path and bytes under a directory, so any change shows.
  g.treeDigest = async (dir) => {
    const r = win
      ? await ps("if (-not (Test-Path -LiteralPath " + psq(dir) + ")) { 'absent'; exit 0 }; $root = (Resolve-Path -LiteralPath " + psq(dir) + ").Path; $lines = Get-ChildItem -LiteralPath $root -Recurse -File -Force | Sort-Object FullName | ForEach-Object { $_.FullName.Substring($root.Length) + ' ' + (Get-FileHash -LiteralPath $_.FullName -Algorithm SHA256).Hash }; $b = [Text.Encoding]::UTF8.GetBytes(($lines -join [char]10)); ([BitConverter]::ToString([Security.Cryptography.SHA256]::Create().ComputeHash($b))).Replace('-', '').ToLower()")
      : await sh("[ -d " + shq(dir) + " ] || { echo absent; exit 0; }; cd " + shq(dir) + " && find . -type f -print0 | sort -z | xargs -0 -r sha256sum | sha256sum | cut -d' ' -f1")
    return r.stdout.trim()
  }
  // Next-launch resolution: a fresh login process of the guest user finds agenv by name.
  g.resolves = async () => {
    const r = win
      ? await ps("$p = [Environment]::GetEnvironmentVariable('Path', 'Machine') + ';' + [Environment]::GetEnvironmentVariable('Path', 'User'); $env:Path = $p; $c = Get-Command agenv -ErrorAction SilentlyContinue; if (-not $c) { 'absent'; exit 1 }; $c.Source; & agenv --native-info")
      : await run(["/bin/bash", "-lc", "command -v agenv && agenv --native-info"])
    const lines = r.stdout.trim().split(/\r?\n/)
    const info = json(lines.slice(1).join("\n"))
    return { exit: r.exit, path: lines[0], commit: info?.commit ?? null, verified: info?.verified ?? null }
  }
  g.capture = async (label) => {
    const dir = ctx.params.shots ? path.resolve(ctx.params.shots) : ctx.tmp("shots")
    const file = path.join(dir, ctx.caseName + "-" + guest.name + "-" + label + ".jpg")
    await show([ctx.caseName + " on " + guest.name + " (agenv " + built.commit.slice(0, 12) + ")", "", ...g.transcript.slice(-36)].join("\n") + "\n")
    const c = await lab(ctx, ["capture", "--name", guest.name, "--dest", file])
    if (c.json?.bytes) g.captures.push({ label, file: path.basename(file), width: c.json.width, height: c.json.height, sha256: createHash("sha256").update(readFileSync(file)).digest("hex") })
    return c.json
  }
  // Puts the journey's transcript on the guest's own display before a capture: the Linux console
  // (tty1), or on Windows a console window opened in the signed-in desktop session by an
  // interactive scheduled task, since PowerShell Direct has no desktop.
  async function show(text) {
    if (!win) return sh("printf '\\033[2J\\033[H' | sudo -n tee /dev/tty1 >/dev/null; printf %s " + shq(b64(text)) + " | base64 -d | sudo -n tee /dev/tty1 >/dev/null")
    const file = join(base, "transcript.txt")
    await g.write(file, text)
    // The base snapshot was taken with the Start menu open; Escape from the new window closes it.
    await g.write(join(base, "show.ps1"), "$Host.UI.RawUI.WindowTitle = 'agenv journey'\nStart-Sleep -Milliseconds 800\n(New-Object -ComObject WScript.Shell).SendKeys('{ESC}')\nClear-Host\nGet-Content -LiteralPath " + psq(file) + "\n")
    const tr = PS + " -NoExit -NoProfile -ExecutionPolicy Bypass -File " + join(base, "show.ps1")
    await run(["C:\\Windows\\System32\\schtasks.exe", "/Create", "/TN", "agenv-journey-show", "/TR", tr, "/SC", "ONCE", "/ST", "23:59", "/IT", "/F"])
    await run(["C:\\Windows\\System32\\schtasks.exe", "/Run", "/TN", "agenv-journey-show"])
    await ps("Start-Sleep -Seconds 6")
    await run(["C:\\Windows\\System32\\schtasks.exe", "/Delete", "/TN", "agenv-journey-show", "/F"])
  }

  if (!win) {
    const libs = (JSON.parse(readFileSync(path.join(built.dir, "manifest.json"), "utf8")).artifacts.find((a) => a.target === "linux-x64")?.osPrerequisites ?? []).map((l) => l.install.apt)
    if (libs.length) {
      await run(["/usr/bin/sudo", "-n", "/usr/bin/apt-get", "update", "-q"], { timeoutMs: 600_000 })
      const r = await run(["/usr/bin/sudo", "-n", "/usr/bin/env", "DEBIAN_FRONTEND=noninteractive", "/usr/bin/apt-get", "install", "-y", "-q", ...libs], { timeoutMs: 900_000 })
      ctx.check("os-prerequisites-installed", r.exit === 0, { libs, exit: r.exit, timedOut: r.timedOut })
    }
  }
  const noNode = win ? await ps("if (Get-Command node,git -ErrorAction SilentlyContinue) { 'found' } else { 'absent' }") : await sh("command -v node git || echo absent")
  ctx.check("guest-has-no-node-or-git", noNode.stdout.trim() === "absent", { stdout: noNode.stdout.trim() })
  const rcDir = join(base, "rc")
  ctx.check("candidate-pushed", await g.push(built.dir, rcDir), { dest: rcDir, commit: built.commit })
  const inst = await g.install(rcDir)
  const res = await g.resolves()
  ctx.check("installed-and-resolves-on-next-launch", inst.exit === 0 && res.exit === 0 && res.commit === built.commit && res.verified === true, { installer: inst.exit, installerOut: inst.stdout.trim().slice(-200), resolvedPath: res.path, commit: res.commit })
  g.rcDir = rcDir
  return g
}

// The profile every journey loads and saves: one settings file the person keeps in their home.
export const SETTINGS_REL = [".agenv-journey", "settings.json"]
// Where the installed agenv keeps its journal, adoptions and drafts for the guest user.
export const stateRoot = (g) => (g.win ? g.join(g.home, "AppData", "Local", "show-me-the-env") : g.join(g.home, ".local", "state", "show-me-the-env"))
export const manifest = () => JSON.stringify({ files: [{ repo: "configs/journey/settings.json", live: "{HOME}/" + SETTINGS_REL.join("/"), rewritePaths: true }], dirs: [], tools: [] }, null, 2)
export const profileSettings = '{"cache":"{{HOME_FS}}/.agenv-journey/cache","theme":"light"}'

// Lays a profile with one settings file into the guest and returns its paths.
export async function seedProfile(g) {
  const data = g.join(g.home, "agenv-profile")
  await g.write(g.join(data, "manifest.json"), manifest())
  await g.write(g.join(data, "configs", "journey", "settings.json"), profileSettings)
  return { data, live: g.join(g.home, ...SETTINGS_REL) }
}

// Guest receipts carry the captures; the manual summary reads them.
export function finish(ctx, g) {
  ctx.check("captured-guest-display", g.captures.length > 0 && g.captures.every((c) => Math.max(c.width, c.height) <= 1600), { captures: g.captures })
}
