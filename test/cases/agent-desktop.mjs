// Task 33: the Claude and ChatGPT (Codex) desktop apps are separate from the claude and codex CLIs.
// Tier F feeds each OS's install record (MSIX package, app bundle, dpkg) to the app adapters and,
// separately, plants the CLIs and the Windows execution aliases claude-desktop.exe and
// chatgpt-desktop.exe on PATH: an app with no install record is not installed however its alias or
// CLI looks, and an installed app never makes the CLI installed. Failure plants an app record next
// to a missing CLI and checks the CLI stays not installed. Live (Linux guest) installs Claude
// Desktop from Anthropic's apt repository at an exact version and reads it back from dpkg; the
// guest has no display, so the app is not launched there.
import { mkdirSync, writeFileSync } from "node:fs"
import path from "node:path"
import { pathToFileURL } from "node:url"
import { ROOT } from "../helpers/harness.mjs"

export const name = "agent-desktop"
export const tier = "F"
const CLAUDE = "4.4212.0"
const mod = (f) => import(pathToFileURL(path.join(ROOT, f)).href)

const records = (installed) => ({
  msix: async (ctx, n) => (installed.includes(n) ? { Name: n, Version: "9.9.9.0", InstallLocation: "C:\\Program Files\\WindowsApps\\" + n + "_9.9.9.0_x64__x", PackageFamilyName: n + "_x" } : null),
  dpkg: async (ctx, p) => (installed.includes(p) ? CLAUDE : null),
  bundle: (ctx, file) => (installed.includes(path.basename(file)) ? { version: "1.2.3" } : null),
})

async function fixture(ctx, { cliMissing }) {
  const A = await mod("adapters/agent-desktop/adapter.mjs")
  const [claudeApp, chatgptApp] = A.adapters
  // Aliases and look-alike commands on PATH, which must never stand in for the apps or the CLIs.
  const bin = ctx.tmp("aliases")
  for (const f of ["claude-desktop.exe", "chatgpt-desktop.exe", "claude-desktop", "chatgpt-desktop"]) writeFileSync(path.join(bin, f), "")
  const env = { PATH: bin }
  for (const platform of ["win32", "darwin", "linux"]) {
    const none = { platform, home: ctx.home, env, appRecords: records([]) }
    ctx.check("alias-is-not-an-app-on-" + platform, !(await claudeApp.detect(none)).installed && !(await chatgptApp.detect(none)).installed, null)
    const both = { ...none, appRecords: records(["Claude", "OpenAI.Codex", "Claude.app", "ChatGPT.app", "claude-desktop"]) }
    const c = await claudeApp.detect(both)
    const g = await chatgptApp.detect(both)
    ctx.check("apps-read-from-install-record-on-" + platform, c.installed && (platform === "linux" ? !g.installed : g.installed), { claude: c.route, chatgpt: g.route })
  }
  // The CLIs' own adapters answer for the CLIs; an installed app record does not move them.
  const { builtinRegistry } = await mod("src/inventory.mjs")
  const reg = await builtinRegistry()
  const cliDir = ctx.tmp("cli")
  const sys = process.platform === "win32" ? [process.env.SystemRoot + "\\System32"] : ["/usr/bin", "/bin"]
  if (!cliMissing) {
    mkdirSync(path.join(cliDir, "node_modules", "codex"), { recursive: true })
    writeFileSync(path.join(cliDir, "node_modules", "codex", "cli.js"), "console.log('codex-cli 0.166.0')\n")
    if (process.platform === "win32") writeFileSync(path.join(cliDir, "codex.cmd"), '@ECHO off\r\n"%_prog%"  "%dp0%\\node_modules\\codex\\cli.js" %*\r\n')
    else { writeFileSync(path.join(cliDir, "codex"), "#!" + process.execPath + "\nconsole.log('codex-cli 0.166.0')\n", { mode: 0o755 }) }
  }
  const cenv = { ...ctx.env(), PATH: [cliDir, bin, path.dirname(process.execPath), ...sys].join(path.delimiter), PATHEXT: ".COM;.EXE;.BAT;.CMD" }
  delete cenv.Path
  const cctx = { platform: process.platform, arch: process.arch, home: ctx.home, env: cenv, appRecords: records(["OpenAI.Codex", "ChatGPT.app"]) }
  const cli = await reg.get("codex").detect(cctx)
  ctx.check("codex-cli-installed", cli.installed === true && cli.executable === true, { installed: cli.installed, executable: cli.executable })
  ctx.check("app-does-not-make-cli", (await chatgptApp.detect({ ...cctx, platform: "win32" })).installed === true && (cliMissing ? cli.installed === false : true), null)
  const L = await mod("src/lifecycle.mjs")
  const quiet = { home: ctx.home, appRecords: records([]) }
  ctx.check("store-install-is-persons-step", (await L.applyOperation(chatgptApp, "install", { platform: "win32", ...quiet })).status === "needs-consent", null)
  ctx.check("app-auth-is-persons-step", (await L.applyOperation(claudeApp, "auth", { platform: "darwin", ...quiet })).status === "needs-auth", null)
  await ctx.run(process.execPath, ["-e", "process.exit(0)"])
}

export async function happy(ctx) { await fixture(ctx, { cliMissing: false }) }

export async function failure(ctx) {
  await fixture(ctx, { cliMissing: true })
  ctx.expectFail(["codex-cli-installed"])
}

export const LIVE_DRIVER = [
  'import os from "node:os"',
  'import path from "node:path"',
  'const [appUrl, variant, version] = process.argv.slice(2)',
  'const L = await import(appUrl + "src/lifecycle.mjs")',
  'const { adapters } = await import(appUrl + "adapters/agent-desktop/adapter.mjs")',
  'const a = adapters[0]',
  'const home = os.homedir()',
  'const ctx = { platform: process.platform, arch: process.arch, home, installRoot: path.join(home, ".local", "share", "agenv", "claude-desktop"), env: { ...process.env, PATH: "/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin" } }',
  'const out = { variant }',
  'const slim = (r) => ({ status: r.status, code: r.code ?? null, summary: String(r.summary ?? "").slice(-500) })',
  'try {',
  '  out.before = (await a.detect(ctx)).installed',
  '  out.install = slim(await L.applyOperation(a, "install", ctx, { version }))',
  '  const d = await a.detect(ctx)',
  '  out.detect = { installed: d.installed, version: d.route?.version ?? null, manager: d.route?.manager ?? null }',
  '  out.cliAfter = (await L.runArgv(["sh", "-c", "command -v claude || echo none"], ctx)).stdout.text.trim()',
  '  out.uninstall = slim(await L.applyOperation(a, "uninstall", ctx, {}))',
  '  out.after = (await a.detect(ctx)).installed',
  '} catch (e) { out.error = String(e?.stack ?? e) }',
  'console.log(JSON.stringify(out))',
].join("\n")

export async function live(ctx, target) {
  const { pickGuest } = await import("../helpers/lab.mjs")
  const { lockGuest, stage } = await import("../adapters/guest-run.mjs")
  const guest = pickGuest(target.guest)
  if (!guest) return ctx.inconclusive("no registered guest named " + target.guest)
  if (guest.os !== "linux") return ctx.inconclusive("on Windows both apps install interactively (needs-consent); only the Linux apt route is driven live")
  const lock = lockGuest(guest.name, name)
  if (!lock.held) return ctx.inconclusive("guest " + guest.name + " is locked by another run (" + lock.file + ")")
  try {
    const g = await stage(ctx, guest, { driver: LIVE_DRIVER })
    if (!g) return
    const r = await g.run([g.url("app") + "/", target.variant, target.variant === "failure" ? "0.0.1" : CLAUDE])
    const out = r.out ?? {}
    ctx.check("driver-reported", r.out !== null && !out.error, out.error ?? r.stderr)
    ctx.check("installed-pinned-version", out.before === false && out.install?.status === "changed" && out.detect?.version === CLAUDE && out.detect?.manager === "system-package", { install: out.install, detect: out.detect })
    ctx.check("app-does-not-make-cli", out.cliAfter === "none", out.cliAfter)
    ctx.check("uninstall-removes-app", out.uninstall?.status === "changed" && out.after === false, out.uninstall)
    ctx.notRun("app-launch", "the Ubuntu server guest has no display, so the Electron app is not launched")
    if (target.variant === "failure") {
      ctx.check("missing-version-fails", out.install?.status === "failed", out.install)
      // apt-get remove of a package that never installed exits 0, so uninstall still holds.
      ctx.expectFail(["installed-pinned-version"])
    }
  } finally { lock.release() }
}

