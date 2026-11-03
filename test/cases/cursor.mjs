// Task 28: Cursor CLI and Cursor desktop are two adapters, so neither one's presence marks the
// other's lifecycle. Tier F plants each product alone in a disposable home (a CLI that prints a
// Cursor release, an app directory with its package.json) and reads both detections, and checks the
// CLI's installer is refused when its bytes differ from the pin. Failure plants a Grok Build agent
// command, which must not count as the Cursor CLI. Live (Linux guest) checks the pin against the
// script Cursor serves today, installs the CLI through it and launches agent without signing in.
import { chmodSync, mkdirSync, writeFileSync } from "node:fs"
import path from "node:path"
import { pathToFileURL } from "node:url"
import { ROOT } from "../helpers/harness.mjs"

export const name = "cursor"
export const tier = "F"
const RELEASE = "2026.10.22-27dcf5f"
const win = process.platform === "win32"
const mod = (f) => import(pathToFileURL(path.join(ROOT, f)).href)

// A command that prints text, as a node script behind the npm-style shim detection already reads.
function plantCommand(dir, cmd, out) {
  mkdirSync(path.join(dir, "node_modules", cmd), { recursive: true })
  writeFileSync(path.join(dir, "node_modules", cmd, "cli.js"), "console.log(" + JSON.stringify(out) + ")\n")
  if (win) return writeFileSync(path.join(dir, cmd + ".cmd"), '@ECHO off\r\n"%_prog%"  "%dp0%\\node_modules\\' + cmd + '\\cli.js" %*\r\n')
  const f = path.join(dir, cmd)
  writeFileSync(f, "#!" + process.execPath + "\nconsole.log(" + JSON.stringify(out) + ")\n")
  chmodSync(f, 0o755)
}

function plantApp(home) {
  const { desktopCandidates } = this
  const c = desktopCandidates({ platform: process.platform, home, env: { LOCALAPPDATA: path.join(home, "AppData", "Local") } }).find((x) => x.dir.startsWith(home))
  // Linux packages install under /usr/share or /opt, which a fixture cannot plant into.
  if (!c) return false
  mkdirSync(path.dirname(c.exe), { recursive: true })
  mkdirSync(path.dirname(c.pkg), { recursive: true })
  writeFileSync(c.exe, "")
  writeFileSync(c.pkg, JSON.stringify({ name: "cursor", version: "3.4.5" }))
  return true
}

async function run(ctx, { foreignAgent }) {
  const C = await mod("adapters/cursor/adapter.mjs")
  const [cli, app] = C.adapters
  const sys = win ? [process.env.SystemRoot + "\\System32"] : ["/usr/bin", "/bin"]
  // CLI alone.
  const homeA = ctx.tmp("cli-only")
  const binA = path.join(homeA, "AppData", "Local", "cursor-agent")
  mkdirSync(binA, { recursive: true })
  plantCommand(binA, "agent", foreignAgent ? "grok 1.0.70" : RELEASE)
  const ctxA = { platform: process.platform, home: homeA, env: { PATH: [binA, path.dirname(process.execPath), ...sys].join(path.delimiter), PATHEXT: ".COM;.EXE;.BAT;.CMD", SystemRoot: process.env.SystemRoot, LOCALAPPDATA: path.join(homeA, "AppData", "Local") } }
  const a1 = await cli.detect(ctxA)
  const a2 = await app.detect(ctxA)
  ctx.check("cli-detected-with-release", a1.executable === true && a1.route?.version === RELEASE, { executable: a1.executable, version: a1.route?.version, ambiguities: a1.ambiguities })
  ctx.check("cli-alone-is-not-the-app", a2.installed === false, a2)
  // App alone.
  const homeB = ctx.tmp("app-only")
  const planted = plantApp.call(C, homeB)
  if (!planted) ctx.notRun("app-detected-with-version", "the Linux app lives under /usr/share/cursor or /opt/Cursor, outside a disposable home")
  const ctxB = { platform: process.platform, home: homeB, env: { PATH: sys.join(path.delimiter), LOCALAPPDATA: path.join(homeB, "AppData", "Local") } }
  const b1 = await cli.detect(ctxB)
  const b2 = await app.detect(ctxB)
  if (planted) ctx.check("app-detected-with-version", b2.installed === true && b2.route?.version === "3.4.5", b2)
  ctx.check("app-alone-is-not-the-cli", b1.installed === false, b1)
  // A recorded process for the receipt: the planted CLI itself.
  await ctx.run(process.execPath, [path.join(binA, "node_modules", "agent", "cli.js")])
  const L = await mod("src/lifecycle.mjs")
  ctx.check("app-install-is-persons-step", (await L.applyOperation(app, "install", ctxB)).status === "needs-consent", null)
  ctx.check("cli-uninstall-unsupported", L.planOperation(cli, "uninstall", ctxA).status === "unsupported", null)
  const unknown = await L.preflight(cli, "install", ctxA, { version: "2020.01.01-0000000" }, { installed: false })
  ctx.check("unpinned-release-refused", unknown.blocked?.code === "no-digest", unknown.blocked)
}

export async function happy(ctx) { await run(ctx, { foreignAgent: false }) }

export async function failure(ctx) {
  await run(ctx, { foreignAgent: true })
  ctx.expectFail(["cli-detected-with-release"])
}

export const LIVE_DRIVER = [
  'import os from "node:os"',
  'const [appUrl, variant, release] = process.argv.slice(2)',
  'const L = await import(appUrl + "src/lifecycle.mjs")',
  'const { adapters } = await import(appUrl + "adapters/cursor/adapter.mjs")',
  'const [cli, app] = adapters',
  'const home = os.homedir()',
  'const ctx = { platform: process.platform, arch: process.arch, home, env: { ...process.env, PATH: "/usr/local/bin:/usr/bin:/bin", SHELL: "/bin/bash" } }',
  'const out = { variant }',
  'const slim = (r) => ({ status: r.status, code: r.code ?? null, summary: String(r.summary ?? "").slice(0, 500) })',
  'try {',
  '  out.install = slim(await L.applyOperation(cli, "install", ctx, { version: release }))',
  '  ctx.env.PATH = home + "/.local/bin:" + ctx.env.PATH',
  '  const d = await cli.detect(ctx)',
  '  out.detect = { installed: d.installed, executable: d.executable, version: d.route?.version ?? null, manager: d.route?.manager ?? null }',
  '  out.app = (await app.detect(ctx)).installed',
  '  const q = await L.runArgv(["agent", "-p", "hello"], ctx, { timeoutMs: 60_000, env: { CURSOR_API_KEY: "" } }).catch((e) => ({ exit: null, stdout: { text: "" }, stderr: { text: e.message } }))',
  '  out.unauthenticated = { exit: q.exit, tail: (q.stderr.text + q.stdout.text).slice(-300) }',
  '} catch (e) { out.error = String(e?.stack ?? e) }',
  'console.log(JSON.stringify(out))',
].join("\n")

export async function live(ctx, target) {
  const { pickGuest } = await import("../helpers/lab.mjs")
  const { lockGuest, stage } = await import("../adapters/guest-run.mjs")
  const { createHash } = await import("node:crypto")
  const guest = pickGuest(target.guest)
  if (!guest) return ctx.inconclusive("no registered guest named " + target.guest)
  if (guest.os !== "linux") return ctx.inconclusive("the Windows route runs Cursor's PowerShell script, which this case drives on Linux only so far")
  const lock = lockGuest(guest.name, name)
  if (!lock.held) return ctx.inconclusive("guest " + guest.name + " is locked by another run (" + lock.file + ")")
  try {
    const { SCRIPTS } = await mod("adapters/cursor/adapter.mjs")
    const served = createHash("sha256").update(Buffer.from(await (await fetch(SCRIPTS[RELEASE].sh.url)).arrayBuffer())).digest("hex")
    ctx.check("published-script-matches-pin", served === SCRIPTS[RELEASE].sh.sha256, { served })
    const g = await stage(ctx, guest, { driver: LIVE_DRIVER })
    if (!g) return
    const r = await g.run([g.url("app") + "/", target.variant, target.variant === "failure" ? "2020.01.01-0000000" : RELEASE])
    const out = r.out ?? {}
    ctx.check("driver-reported", r.out !== null && !out.error, out.error ?? r.stderr)
    ctx.check("installed-pinned-release", out.install?.status === "changed" && out.detect?.version === RELEASE, out)
    ctx.check("cli-is-not-the-app", out.app === false, null)
    ctx.check("no-credential-no-inference", out.unauthenticated?.exit !== 0, out.unauthenticated)
    if (target.variant === "failure") {
      ctx.check("unpinned-release-refused", out.install?.code === "no-digest", out.install)
      ctx.expectFail(["installed-pinned-release"])
    }
  } finally { lock.release() }
}

