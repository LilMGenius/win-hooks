// Task 31: Hermes native and WSL are separate adapters. Tier F reads both plans on every OS (WSL
// only on Windows), parses wsl -l -v as wsl.exe prints it (UTF-16 with NULs), and drives the WSL
// adapter on this host only when no WSL2 distribution exists, where it must answer needs-consent
// rather than install anything. Live (Linux guest) installs the pinned release natively, launches
// hermes, and uninstalls it keeping ~/.hermes data.
import path from "node:path"
import { pathToFileURL } from "node:url"
import { ROOT } from "../helpers/harness.mjs"

export const name = "hermes"
export const tier = "F"
const VERSION = "0.22.6"
const mod = (f) => import(pathToFileURL(path.join(ROOT, f)).href)

async function fixture(ctx, { wsl1Only }) {
  const H = await mod("adapters/hermes/adapter.mjs")
  const L = await mod("src/lifecycle.mjs")
  const [native, wsl] = H.adapters
  for (const platform of ["linux", "darwin", "win32"]) {
    const p = L.planOperation(native, "install", { platform, home: ctx.home }, { version: VERSION })
    const args = p.steps?.[0]?.script?.args ?? []
    ctx.check("native-pinned-on-" + platform, p.status === "planned" && args.includes(H.RELEASES[VERSION]), p)
  }
  ctx.check("wsl-only-on-windows", L.planOperation(wsl, "install", { platform: "linux" }).status === "unsupported", null)
  const listing = Buffer.from("  NAME      STATE           VERSION\r\n* Ubuntu    Stopped         " + (wsl1Only ? 1 : 2) + "\r\n  Debian    Running         1\r\n", "utf16le").toString("latin1")
  const distros = H.parseWslList(listing)
  ctx.check("wsl2-default-found", distros.some((d) => d.default && d.version === 2), distros)
  ctx.check("wsl-enable-is-persons-step", (await L.applyOperation(wsl, "service", { platform: "win32" })).status === "needs-consent", null)
  const unknown = await L.preflight(native, "install", { platform: "linux", home: ctx.home }, { version: "0.0.1" }, { installed: false })
  ctx.check("unpinned-release-refused", unknown.blocked?.code === "no-digest", unknown.blocked)
  await ctx.run(process.execPath, ["-e", "process.exit(0)"])
}

export async function happy(ctx) { await fixture(ctx, { wsl1Only: false }) }

export async function failure(ctx) {
  await fixture(ctx, { wsl1Only: true })
  ctx.expectFail(["wsl2-default-found"])
}

export const LIVE_DRIVER = [
  'import { existsSync } from "node:fs"',
  'import os from "node:os"',
  'import path from "node:path"',
  'const [appUrl, variant, version] = process.argv.slice(2)',
  'const L = await import(appUrl + "src/lifecycle.mjs")',
  'const { adapters } = await import(appUrl + "adapters/hermes/adapter.mjs")',
  'const a = adapters[0]',
  'const home = os.homedir()',
  '// The PATH an Ubuntu login shell has: the installer\'s product build calls tools under sbin.',
  'const ctx = { platform: process.platform, arch: process.arch, home, env: { ...process.env, PATH: "/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin", SHELL: "/bin/bash" } }',
  'const out = { variant }',
  'const slim = (r) => ({ status: r.status, code: r.code ?? null, summary: String(r.summary ?? "").slice(-500) })',
  'try {',
  '  out.install = slim(await L.applyOperation(a, "install", ctx, { version }))',
  '  try { out.installLog = (await import("node:fs")).readFileSync(path.join(home, ".hermes", "logs", "errors.log"), "utf8").slice(-2000) } catch {}',
  '  ctx.env.PATH = home + "/.local/bin:" + ctx.env.PATH',
  '  const d = await a.detect(ctx)',
  '  out.detect = { installed: d.installed, executable: d.executable, version: d.route?.version ?? null, manager: d.route?.manager ?? null }',
  '  const help = await L.runArgv(["hermes", "uninstall", "--help"], ctx, { timeoutMs: 60_000 }).catch((e) => ({ stdout: { text: e.message }, stderr: { text: "" } }))',
  '  out.uninstallHelp = (help.stdout.text + help.stderr.text).slice(0, 1200)',
  '  out.uninstall = slim(await L.applyOperation(a, "uninstall", ctx, {}))',
  '  out.after = (await a.detect(ctx)).installed',
  '  out.dataKept = existsSync(path.join(home, ".hermes"))',
  '} catch (e) { out.error = String(e?.stack ?? e) }',
  'console.log(JSON.stringify(out))',
].join("\n")

export async function live(ctx, target) {
  const { pickGuest } = await import("../helpers/lab.mjs")
  const { lockGuest, stage } = await import("../adapters/guest-run.mjs")
  const guest = pickGuest(target.guest)
  if (!guest) return ctx.inconclusive("no registered guest named " + target.guest)
  if (guest.os !== "linux") return ctx.inconclusive("the Windows native route has no live driver yet")
  const lock = lockGuest(guest.name, name)
  if (!lock.held) return ctx.inconclusive("guest " + guest.name + " is locked by another run (" + lock.file + ")")
  try {
    const g = await stage(ctx, guest, { driver: LIVE_DRIVER })
    if (!g) return
    const r = await g.run([g.url("app") + "/", target.variant, target.variant === "failure" ? "0.0.1" : VERSION])
    const out = r.out ?? {}
    ctx.check("driver-reported", r.out !== null && !out.error, out.error ?? r.stderr)
    ctx.check("installed-pinned-version", out.install?.status === "changed" && out.detect?.version === VERSION, { install: out.install, detect: out.detect, log: out.installLog })
    if (target.variant === "failure") {
      ctx.check("unpinned-release-refused", out.install?.code === "no-digest", out.install)
      ctx.expectFail(["installed-pinned-version"])
      return
    }
    ctx.check("uninstall-removes-cli-keeps-data", out.uninstall?.status === "changed" && out.after === false && out.dataKept === true, { uninstall: out.uninstall, after: out.after, help: out.uninstallHelp })
  } finally { lock.release() }
}

