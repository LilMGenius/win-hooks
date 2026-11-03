// Task 32: gajae-code's gjc command contract. Tier F plans the tagged installer on every OS and
// checks the plan names the exact release; it plants a gjc that reports a gajae-code version and,
// for the failure variant, a second program also named gjc earlier on PATH that does not, which
// must be reported as a foreign command rather than counted as gajae-code. Live (Linux guest)
// installs v0.19.3 through the pinned installer and launches gjc --version from a fresh login shell.
import { chmodSync, mkdirSync, writeFileSync } from "node:fs"
import path from "node:path"
import { pathToFileURL } from "node:url"
import { ROOT } from "../helpers/harness.mjs"

export const name = "gajae-code"
export const tier = "F"
const VERSION = "0.19.3"
const win = process.platform === "win32"
const mod = (f) => import(pathToFileURL(path.join(ROOT, f)).href)

function plant(dir, out) {
  mkdirSync(path.join(dir, "node_modules", "gjc"), { recursive: true })
  writeFileSync(path.join(dir, "node_modules", "gjc", "cli.js"), "console.log(" + JSON.stringify(out) + ")\n")
  if (win) return writeFileSync(path.join(dir, "gjc.cmd"), '@ECHO off\r\n"%_prog%"  "%dp0%\\node_modules\\gjc\\cli.js" %*\r\n')
  writeFileSync(path.join(dir, "gjc"), "#!" + process.execPath + "\nconsole.log(" + JSON.stringify(out) + ")\n")
  chmodSync(path.join(dir, "gjc"), 0o755)
}

async function fixture(ctx, { collision }) {
  const { adapters, RELEASES } = await mod("adapters/gajae-code/adapter.mjs")
  const L = await mod("src/lifecycle.mjs")
  const a = adapters[0]
  for (const [platform, arch] of [["linux", "x64"], ["darwin", "arm64"], ["win32", "x64"]]) {
    const p = L.planOperation(a, "install", { platform, arch, home: ctx.home }, { version: VERSION })
    const s = p.steps?.[0]?.script
    ctx.check("installer-pinned-on-" + platform, p.status === "planned" && s?.args?.includes("v" + VERSION) && s.sha256 === RELEASES[VERSION][platform === "win32" ? "ps1" : "sh"].sha256, p)
  }
  const arm = await L.preflight(a, "install", { platform: "win32", arch: "arm64", home: ctx.home }, { version: VERSION }, { installed: false })
  ctx.check("windows-arm64-unsupported", arm.blocked?.code === "no-binary", arm.blocked)
  const good = ctx.tmp("gjc")
  const bad = ctx.tmp("other")
  plant(good, "gjc " + VERSION)
  plant(bad, "usage: gjc [options] (an unrelated tool)")
  const sys = win ? [process.env.SystemRoot + "\\System32"] : ["/usr/bin", "/bin"]
  const dirs = collision ? [bad, good] : [good]
  const env = { PATH: [...dirs, path.dirname(process.execPath), ...sys].join(path.delimiter), PATHEXT: ".COM;.EXE;.BAT;.CMD", SystemRoot: process.env.SystemRoot }
  const d = await a.detect({ platform: process.platform, home: ctx.home, env })
  ctx.check("gjc-is-gajae-code", d.executable === true && d.route?.version === VERSION && !d.ambiguities.some((x) => x.kind === "foreign-command"), { version: d.route?.version, ambiguities: d.ambiguities })
  if (collision) ctx.check("foreign-gjc-named", d.ambiguities.some((x) => x.kind === "foreign-command") && d.ambiguities.some((x) => x.kind === "collision"), d.ambiguities)
  ctx.check("uninstall-unsupported", L.planOperation(a, "uninstall", { platform: "linux" }).status === "unsupported", null)
  await ctx.run(process.execPath, [path.join(good, "node_modules", "gjc", "cli.js")])
}

export async function happy(ctx) { await fixture(ctx, { collision: false }) }

export async function failure(ctx) {
  await fixture(ctx, { collision: true })
  ctx.expectFail(["gjc-is-gajae-code"])
}

export const LIVE_DRIVER = [
  'import os from "node:os"',
  'const [appUrl, variant, version] = process.argv.slice(2)',
  'const L = await import(appUrl + "src/lifecycle.mjs")',
  'const { adapters } = await import(appUrl + "adapters/gajae-code/adapter.mjs")',
  'const a = adapters[0]',
  'const home = os.homedir()',
  'const ctx = { platform: process.platform, arch: process.arch, home, env: { ...process.env, PATH: "/usr/local/bin:/usr/bin:/bin", SHELL: "/bin/bash" } }',
  'const out = { variant }',
  'const slim = (r) => ({ status: r.status, code: r.code ?? null, summary: String(r.summary ?? "").slice(-500) })',
  'try {',
  '  out.install = slim(await L.applyOperation(a, "install", ctx, { version }))',
  '  ctx.env.PATH = home + "/.local/bin:" + ctx.env.PATH',
  '  const d = await a.detect(ctx)',
  '  out.detect = { installed: d.installed, executable: d.executable, version: d.route?.version ?? null, manager: d.route?.manager ?? null, ambiguities: d.ambiguities }',
  '} catch (e) { out.error = String(e?.stack ?? e) }',
  'console.log(JSON.stringify(out))',
].join("\n")

export async function live(ctx, target) {
  const { pickGuest } = await import("../helpers/lab.mjs")
  const { lockGuest, stage } = await import("../adapters/guest-run.mjs")
  const guest = pickGuest(target.guest)
  if (!guest) return ctx.inconclusive("no registered guest named " + target.guest)
  if (guest.os !== "linux") return ctx.inconclusive("the Windows route has no live driver yet")
  const lock = lockGuest(guest.name, name)
  if (!lock.held) return ctx.inconclusive("guest " + guest.name + " is locked by another run (" + lock.file + ")")
  try {
    const g = await stage(ctx, guest, { driver: LIVE_DRIVER })
    if (!g) return
    const r = await g.run([g.url("app") + "/", target.variant, target.variant === "failure" ? "0.0.1" : VERSION])
    const out = r.out ?? {}
    ctx.check("driver-reported", r.out !== null && !out.error, out.error ?? r.stderr)
    ctx.check("installed-pinned-version", out.install?.status === "changed" && out.detect?.version === VERSION && out.detect?.manager === "gjc-installer", { install: out.install, detect: out.detect })
    if (target.variant === "failure") {
      ctx.check("unpinned-release-refused", out.install?.code === "no-digest", out.install)
      ctx.expectFail(["installed-pinned-version"])
    }
  } finally { lock.release() }
}

