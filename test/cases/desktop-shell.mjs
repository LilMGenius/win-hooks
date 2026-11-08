// The PC window (agenv desktop, a Tauri v2 shell over the agenv ui server). Tier F runs the command
// with a stand-in window program that reads the page address from stdin like the real one: happy
// loads the page and calls the API with the launch secret, then closes, and nothing may listen
// afterwards; failure tampers a candidate's window binary (verify and the installer must refuse
// it) and sends a forged secret and a forged Origin (the server must refuse both). Live installs a
// release candidate on a clean guest, opens the real window in the guest's desktop session (a
// virtual X display on Ubuntu), reads the page it serves, closes the window the way a window
// manager does, and requires the server gone and no agenv process or listener left.
import { createHash } from "node:crypto"
import { cpSync, existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs"
import path from "node:path"
import { pathToFileURL } from "node:url"
import { ROOT } from "../helpers/harness.mjs"

export const name = "desktop-shell"
export const tier = "F"

// Windows PowerShell 5.1 loads its own modules only when PSModulePath does not point at PowerShell
// 7's, which a caller started from pwsh passes on (Get-FileHash is then not found).
const ps51Env = (env) => Object.fromEntries(Object.entries(env).filter(([k]) => k.toUpperCase() !== "PSMODULEPATH"))
const sha = (b) => createHash("sha256").update(b).digest("hex")
const STAND_IN = [
  "const rl = require('readline').createInterface({ input: process.stdin })",
  "rl.once('line', async (line) => {",
  "  const url = new URL(line); const token = new URLSearchParams(url.hash.slice(1)).get('token'); const base = url.origin; const mode = process.argv[3]",
  "  const r = { port: Number(url.port), argv: process.argv.slice(3) }",
  "  r.page = (await fetch(base + '/')).status",
  "  r.api = (await fetch(base + '/api/status', { headers: { authorization: 'Bearer ' + token } })).status",
  "  if (mode === 'forge') {",
  "    r.forgedToken = (await fetch(base + '/api/status', { headers: { authorization: 'Bearer ' + 'A'.repeat(token.length) } })).status",
  "    r.forgedOrigin = (await fetch(base + '/api/save/apply', { method: 'POST', headers: { authorization: 'Bearer ' + token, origin: 'http://evil.invalid', 'content-type': 'application/json' }, body: JSON.stringify({ digest: '0'.repeat(64) }) })).status",
  "  }",
  "  require('fs').writeFileSync(process.argv[2], JSON.stringify(r))",
  "  console.log(JSON.stringify({ ready: true, ms: 1 }))",
  "  process.exit(0)",
  "})",
].join("\n")

const DRIVER = [
  "const [root, standIn, report, mode, home] = process.argv.slice(1)",
  "const { desktop } = await import(new URL('src/commands/desktop.mjs', root).href)",
  "let printed = ''",
  "const out = await desktop({}, { env: { ...process.env, AGENV_DATA_ROOT: '' }, platform: process.platform, arch: process.arch, home, stateRoot: home + '/state' }, { shell: [process.execPath, standIn, report, mode], out: { write: (s) => { printed += s } } })",
  "const net = await import('node:net')",
  "const seen = JSON.parse((await import('node:fs')).readFileSync(report, 'utf8'))",
  "const listening = await new Promise((resolve) => { const s = net.connect({ host: '127.0.0.1', port: seen.port }, () => { s.destroy(); resolve(true) }); s.on('error', () => resolve(false)) })",
  "console.log(JSON.stringify({ exitCode: out.exitCode, ready: out.ready, printed, seen, listening }))",
].join("\n")

async function drive(ctx, mode) {
  const dir = ctx.tmp("desktop")
  const standIn = path.join(dir, "stand-in.cjs")
  writeFileSync(standIn, STAND_IN)
  const r = await ctx.run(process.execPath, ["--input-type=module", "-e", DRIVER, pathToFileURL(ROOT + path.sep).href, standIn, path.join(dir, "report.json"), mode, dir], { env: ctx.env(), timeoutMs: 60_000 })
  return JSON.parse(r.stdout.toString().trim().split("\n").pop())
}

export async function happy(ctx) {
  const o = await drive(ctx, "plain")
  ctx.check("window-served-page", o.exitCode === 0 && o.ready && o.seen.page === 200 && o.seen.api === 200, { exitCode: o.exitCode, ready: o.ready, page: o.seen.page, api: o.seen.api })
  ctx.check("secret-off-command-line", !o.seen.argv.some((a) => /token|#/.test(a)) && !o.printed.includes("token"), { argv: o.seen.argv })
  ctx.check("closing-stops-server", !o.listening && /serving 127\.0\.0\.1:\d+/.test(o.printed), { port: o.seen.port, listening: o.listening })
  if (process.platform === "win32" || process.platform === "linux") {
    const dir = ctx.tmp("rc")
    candidate(dir)
    const target = ctx.tmp("installed")
    const r = await install(ctx, dir, target)
    const want = process.platform === "win32" ? ["agenv-desktop.exe", "agenv.exe"] : ["agenv", "agenv-desktop"]
    const left = existsSync(target) ? readdirSync(target).sort() : []
    ctx.check("installer-placed-shell", r.record.exit === 0 && want.every((f) => left.includes(f)), { exit: r.record.exit, left })
    // The target is in this host's temp folder, which install.ps1 keeps off the user PATH; a run
    // that wrote it left one dead entry per run on the operator's real PATH (measured 2026-11-09).
    if (process.platform === "win32") ctx.check("installer-left-path-alone", /left your PATH unchanged: .+ is inside the temp folder/.test(r.stdout.toString()) && !/to your PATH/.test(r.stdout.toString()), { stdout: r.stdout.toString().trim().split(/\r?\n/) })
  } else ctx.notRun("installer-placed-shell", "this candidate's installers cover Windows and Linux only")
}

const install = (ctx, dir, target) => process.platform === "win32"
  ? ctx.run("C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe", ["-NoProfile", "-ExecutionPolicy", "Bypass", "-File", path.join(dir, "install.ps1"), "-Target", target], { env: ps51Env(ctx.env()), expectExit: "any" })
  : ctx.run("/bin/sh", [path.join(dir, "install.sh"), target], { env: ctx.env(), expectExit: "any" })

// A candidate folder holding fake binaries, listed in manifest.json and SHA256SUMS the way assemble
// writes them, with the real installers.
function candidate(dir) {
  const files = [["win-x64/agenv.exe", "engine"], ["win-x64/agenv-desktop.exe", "window"], ["linux-x64/agenv", "engine"], ["linux-x64/agenv-desktop", "window"]]
  const artifacts = []
  for (const [rel, body] of files) { mkdirSync(path.join(dir, path.dirname(rel)), { recursive: true }); writeFileSync(path.join(dir, rel), body + " " + rel); artifacts.push({ file: rel, sha256: sha(readFileSync(path.join(dir, rel))) }) }
  for (const n of ["install.ps1", "install.sh"]) { cpSync(path.join(ROOT, "packaging", n), path.join(dir, n)); artifacts.push({ file: n, sha256: sha(readFileSync(path.join(dir, n))) }) }
  artifacts.sort((a, b) => a.file.localeCompare(b.file))
  writeFileSync(path.join(dir, "manifest.json"), JSON.stringify({ schema: "agenv-release-candidate/1", artifacts }, null, 2))
  writeFileSync(path.join(dir, "SHA256SUMS"), artifacts.map((a) => a.sha256 + "  " + a.file).join("\n") + "\n")
}

export async function failure(ctx) {
  const { verifyCandidate } = await import("../../scripts/release-candidate.mjs")
  const dir = ctx.tmp("rc")
  candidate(dir)
  const shell = process.platform === "win32" ? "win-x64/agenv-desktop.exe" : "linux-x64/agenv-desktop"
  writeFileSync(path.join(dir, shell), "tampered window")
  const v = verifyCandidate(dir)
  ctx.check("tampered-shell-verified", v.problems.length === 0, v.problems)
  ctx.check("tampered-shell-refused", v.problems.some((p) => p.startsWith(shell + ": sha256")), v.problems)
  const target = ctx.tmp("installed")
  if (process.platform === "win32" || process.platform === "linux") {
    const r = await install(ctx, dir, target)
    const left = existsSync(target) ? readdirSync(target) : []
    ctx.check("tampered-shell-installed", r.record.exit === 0 || left.some((f) => f.startsWith("agenv")), { exit: r.record.exit, left })
    ctx.check("install-refused-tampered", r.record.exit === 5 && !left.some((f) => f.startsWith("agenv")), { exit: r.record.exit, left })
  } else ctx.notRun("install-refused-tampered", "this candidate's installers cover Windows and Linux only")
  const o = await drive(ctx, "forge")
  ctx.check("forged-token-served", o.seen.forgedToken === 200, { status: o.seen.forgedToken })
  ctx.check("forged-token-refused", o.seen.forgedToken === 401, { status: o.seen.forgedToken })
  ctx.check("forged-origin-changed", o.seen.forgedOrigin === 200, { status: o.seen.forgedOrigin })
  ctx.check("forged-origin-refused", o.seen.forgedOrigin === 403 && !o.listening, { status: o.seen.forgedOrigin, listening: o.listening })
  ctx.expectFail(["tampered-shell-verified", ...(process.platform === "win32" || process.platform === "linux" ? ["tampered-shell-installed"] : []), "forged-token-served", "forged-origin-changed"])
}

// Only this guest's target goes in, with its SHA256SUMS lines, since the other target's 150 MB
// binary is never used there; the installer checks every file it is given before writing.
function stage(ctx, rc, targetName, installer) {
  const dir = path.join(ctx.tmp("stage"), "rc")
  const keep = (f) => f.startsWith(targetName + "/") || f === installer || f === "THIRD-PARTY-NOTICES.txt"
  const lines = readFileSync(path.join(rc, "SHA256SUMS"), "utf8").split("\n").filter((l) => l && keep(l.split("  ")[1]))
  for (const l of lines) { const f = l.split("  ")[1]; mkdirSync(path.dirname(path.join(dir, f)), { recursive: true }); cpSync(path.join(rc, f), path.join(dir, f)) }
  writeFileSync(path.join(dir, "SHA256SUMS"), lines.join("\n") + "\n")
  return { dir, files: lines.map((l) => l.split("  ")[1]) }
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

export async function live(ctx, target) {
  if (target.variant === "failure") return ctx.inconclusive("the failure variant runs at tier F")
  const { guestRun, interactiveTaskArgv, lab, pickGuest, restoreGuest } = await import("../helpers/lab.mjs")
  const guest = pickGuest(target.guest)
  if (!guest) return ctx.inconclusive("no registered guest named " + target.guest)
  const rc = process.env.AGENV_RC_DIR
  if (!rc) return ctx.inconclusive("AGENV_RC_DIR names no release candidate")
  const win = guest.os === "windows"
  const shellFile = win ? "win-x64/agenv-desktop.exe" : "linux-x64/agenv-desktop"
  if (!existsSync(path.join(rc, shellFile))) return ctx.inconclusive("the candidate at " + rc + " holds no " + shellFile)
  const staged = stage(ctx, rc, win ? "win-x64" : "linux-x64", win ? "install.ps1" : "install.sh")
  ctx.check("staged-candidate", staged.files.includes(shellFile), { files: staged.files })
  if (!(await restoreGuest(ctx, guest))) return
  return win ? liveWindows(ctx, guest, staged, { guestRun, interactiveTaskArgv, lab }) : liveLinux(ctx, guest, staged, { guestRun, lab })
}

const PS = "C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe"
const ps = (t) => [PS, "-NoProfile", "-NonInteractive", "-EncodedCommand", Buffer.from(t, "utf16le").toString("base64")]

async function liveWindows(ctx, guest, staged, { guestRun, interactiveTaskArgv, lab }) {
  // lab push creates the destination's parent first, which must not be a drive root.
  const base = "C:\\agenv-run\\rc"
  const pushed = await lab(ctx, ["push", "--name", guest.name, "--src", staged.dir, "--dest", base], { timeoutMs: 85_000 })
  ctx.check("pushed-candidate", pushed.record.exit === 0, pushed.json)
  const inst = await guestRun(ctx, guest, [PS, "-NoProfile", "-ExecutionPolicy", "Bypass", "-File", base + "\\install.ps1"])
  const installed = /agenv-desktop\.exe [0-9a-f]{64}/.test(inst?.stdout ?? "")
  ctx.check("guest-installed-shell", inst?.exit === 0 && installed, { exit: inst?.exit, stdout: (inst?.stdout ?? "").trim().split(/\r?\n/) })
  if (!installed) return
  const out = base + "\\desktop.out"
  const launchArg = '/d /c ""%LOCALAPPDATA%\\Programs\\agenv\\agenv.exe" desktop > "' + out + '" 2>&1"'
  await guestRun(ctx, guest, interactiveTaskArgv("agenv-desktop-launch", "C:\\Windows\\System32\\cmd.exe", launchArg))
  await guestRun(ctx, guest, ps("Start-ScheduledTask -TaskName agenv-desktop-launch; 'started'"))
  let port = null
  let ready = false
  for (let i = 0; i < 20 && !ready; i++) {
    await sleep(3000)
    const t = (await guestRun(ctx, guest, ps("Get-Content -Raw -LiteralPath '" + out + "' -ErrorAction SilentlyContinue")))?.stdout ?? ""
    port = Number(t.match(/serving 127\.0\.0\.1:(\d+)/)?.[1] ?? 0) || port
    ready = /window is open/.test(t)
  }
  const page = await guestRun(ctx, guest, ps("$r = Invoke-WebRequest -UseBasicParsing 'http://127.0.0.1:" + port + "/'; [string]$r.StatusCode + ' ' + ($r.Content -match '<title>agenv</title>'); $s = Get-CimInstance Win32_Process -Filter \"Name='agenv-desktop.exe'\"; 'pid=' + $s.ProcessId; 'secretOnCommandLine=' + ($s.CommandLine -match 'token|#')"))
  const pt = page?.stdout ?? ""
  ctx.check("guest-window-served-page", ready && /^200 True/m.test(pt), { port, ready, page: pt.trim().split(/\r?\n/) })
  ctx.check("guest-secret-off-command-line", /secretOnCommandLine=False/.test(pt), null)
  const pid = pt.match(/pid=(\d+)/)?.[1]
  await guestRun(ctx, guest, interactiveTaskArgv("agenv-desktop-close", "C:\\Windows\\System32\\taskkill.exe", "/PID " + pid))
  await guestRun(ctx, guest, ps("Start-ScheduledTask -TaskName agenv-desktop-close; 'started'"))
  let after = ""
  for (let i = 0; i < 10; i++) {
    await sleep(3000)
    after = (await guestRun(ctx, guest, ps("'agenv=' + @(Get-Process agenv,agenv-desktop -ErrorAction SilentlyContinue).Count; 'listen=' + @(Get-NetTCPConnection -LocalPort " + port + " -State Listen -ErrorAction SilentlyContinue).Count; Get-Content -Raw -LiteralPath '" + out + "'")))?.stdout ?? ""
    if (/agenv=0/.test(after)) break
  }
  ctx.check("guest-window-closed-stops-server", /agenv=0/.test(after) && /window closed; the server on 127\.0\.0\.1:\d+ stopped/.test(after), { after: after.trim().split(/\r?\n/) })
  ctx.check("guest-nothing-listens", /listen=0/.test(after), { port })
}

// Sends WM_DELETE_WINDOW to each top-level window named agenv, as a window manager's close button
// does; the guest has no window manager under its virtual display.
const CLOSER = [
  "import ctypes, subprocess, sys",
  "x = ctypes.cdll.LoadLibrary('libX11.so.6')",
  "x.XOpenDisplay.restype = ctypes.c_void_p",
  "x.XInternAtom.restype = ctypes.c_ulong",
  "x.XInternAtom.argtypes = [ctypes.c_void_p, ctypes.c_char_p, ctypes.c_int]",
  "class CM(ctypes.Structure): _fields_ = [('type', ctypes.c_int), ('serial', ctypes.c_ulong), ('send_event', ctypes.c_int), ('display', ctypes.c_void_p), ('window', ctypes.c_ulong), ('message_type', ctypes.c_ulong), ('format', ctypes.c_int), ('l', ctypes.c_long * 5)]",
  "class EV(ctypes.Union): _fields_ = [('xclient', CM), ('pad', ctypes.c_long * 24)]",
  "x.XSendEvent.argtypes = [ctypes.c_void_p, ctypes.c_ulong, ctypes.c_int, ctypes.c_long, ctypes.POINTER(EV)]",
  "d = x.XOpenDisplay(None)",
  "ids = subprocess.run(['xdotool', 'search', '--name', '^agenv$'], capture_output=True, text=True).stdout.split()",
  "proto = x.XInternAtom(d, b'WM_PROTOCOLS', 0); dele = x.XInternAtom(d, b'WM_DELETE_WINDOW', 0)",
  "for w in ids:",
  "    e = EV(); e.xclient.type = 33; e.xclient.window = int(w); e.xclient.message_type = proto; e.xclient.format = 32; e.xclient.l[0] = dele",
  "    x.XSendEvent(d, int(w), 0, 0, ctypes.byref(e))",
  "x.XFlush(d)",
  "print('closed', len(ids))",
].join("\n")

async function liveLinux(ctx, guest, staged, { guestRun, lab }) {
  const sh = (t) => ["/bin/sh", "-c", t]
  const base = "/var/tmp/agenv-rc"
  const pushed = await lab(ctx, ["push", "--name", guest.name, "--src", staged.dir, "--dest", base], { timeoutMs: 85_000 })
  ctx.check("pushed-candidate", pushed.record.exit === 0, pushed.json)
  // libatomic1 for agenv and libwebkit2gtk-4.1-0 for its window are the candidate's osPrerequisites;
  // Xvfb and xdotool give the server image a display and a way to find the window.
  await guestRun(ctx, guest, sh("nohup sh -c 'sudo -n apt-get update -q && sudo -n DEBIAN_FRONTEND=noninteractive apt-get install -y -q libatomic1 libwebkit2gtk-4.1-0 xvfb xdotool && echo APT-DONE' > /var/tmp/apt.log 2>&1 & echo started"))
  let apt = ""
  for (let i = 0; i < 40 && !/APT-DONE|E: /.test(apt); i++) { await sleep(6000); apt = (await guestRun(ctx, guest, sh("tail -n 2 /var/tmp/apt.log")))?.stdout ?? "" }
  ctx.check("guest-prerequisites", /APT-DONE/.test(apt), { tail: apt.trim() })
  const inst = await guestRun(ctx, guest, sh("sh " + base + "/install.sh"))
  const installed = /agenv-desktop [0-9a-f]{64}/.test(inst?.stdout ?? "")
  ctx.check("guest-installed-shell", inst?.exit === 0 && installed, { exit: inst?.exit, stdout: (inst?.stdout ?? "").trim().split("\n") })
  if (!installed) return
  writeFileSync(path.join(ctx.tmp("closer"), "close.py"), CLOSER)
  const closer = path.join(path.dirname(staged.dir), "close.py")
  writeFileSync(closer, CLOSER)
  await lab(ctx, ["push", "--name", guest.name, "--src", closer, "--dest", "/var/tmp/close.py"])
  const out = "/var/tmp/desktop.out"
  await guestRun(ctx, guest, sh("nohup sh -c 'Xvfb :99 -screen 0 1280x800x24 >/var/tmp/xvfb.log 2>&1 & sleep 2; DISPLAY=:99 \"$HOME/.local/bin/agenv\" desktop > " + out + " 2>&1' >/dev/null 2>&1 & echo started"))
  let port = null
  let ready = false
  for (let i = 0; i < 20 && !ready; i++) {
    await sleep(3000)
    const t = (await guestRun(ctx, guest, sh("cat " + out + " 2>/dev/null")))?.stdout ?? ""
    port = Number(t.match(/serving 127\.0\.0\.1:(\d+)/)?.[1] ?? 0) || port
    ready = /window is open/.test(t)
  }
  const page = await guestRun(ctx, guest, sh("curl -s -o /var/tmp/page.html -w '%{http_code}' http://127.0.0.1:" + port + "/; echo; grep -c '<title>agenv</title>' /var/tmp/page.html; echo secretOnCommandLine=$(ps -eo args | grep '[a]genv-desktop' | grep -c -e token -e '#')"))
  const pt = page?.stdout ?? ""
  ctx.check("guest-window-served-page", ready && /^200\n1\b/m.test(pt), { port, ready, page: pt.trim().split("\n") })
  ctx.check("guest-secret-off-command-line", /secretOnCommandLine=0/.test(pt), null)
  const closed = await guestRun(ctx, guest, sh("DISPLAY=:99 python3 /var/tmp/close.py"))
  let after = ""
  for (let i = 0; i < 10; i++) {
    await sleep(3000)
    after = (await guestRun(ctx, guest, sh("echo agenv=$(pgrep -c -x 'agenv|agenv-desktop'); echo listen=$(ss -Hltn 'sport = :" + port + "' | wc -l); cat " + out)))?.stdout ?? ""
    if (/agenv=0/.test(after)) break
  }
  ctx.check("guest-window-closed-stops-server", /closed [1-9]/.test(closed?.stdout ?? "") && /agenv=0/.test(after) && /window closed; the server on 127\.0\.0\.1:\d+ stopped/.test(after), { closer: (closed?.stdout ?? "").trim(), after: after.trim().split("\n") })
  ctx.check("guest-nothing-listens", /listen=0/.test(after), { port })
}
