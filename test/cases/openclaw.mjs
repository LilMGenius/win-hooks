// Task 30: OpenClaw, a CLI plus a persistent Gateway service. Tier F reads the plan for every
// operation, the npm route needing the node prerequisite, and that uninstall never names --state or
// --workspace. It starts no Gateway on the developer machine. Live (Linux guest, network on): Node
// through the node adapter, openclaw through npm, the Gateway through openclaw gateway install/start
// with health read separately, stop through gateway stop, then uninstall removes the service and the
// package and leaves ~/.openclaw. Failure plants an unrelated systemd user unit and a process
// listening on the Gateway's port; the unrelated unit must survive uninstall.
import path from "node:path"
import { pathToFileURL } from "node:url"
import { ROOT } from "../helpers/harness.mjs"

export const name = "openclaw"
export const tier = "F"
const VERSION = "2026.10.10"
const mod = (f) => import(pathToFileURL(path.join(ROOT, f)).href)

async function fixture(ctx, { foreignOwner }) {
  const { adapters } = await mod("adapters/openclaw/adapter.mjs")
  const L = await mod("src/lifecycle.mjs")
  const a = adapters[0]
  const c = { platform: "linux", home: ctx.home, env: { PATH: "" } }
  const install = L.planOperation(a, "install", c, { version: VERSION })
  ctx.check("install-pinned-through-npm", install.status === "planned" && install.steps[0].run.join(" ") === "npm install -g openclaw@" + VERSION && install.requires.includes("node"), install)
  const un = L.planOperation(a, "uninstall", c)
  const argv = un.steps.map((s) => s.run.join(" "))
  ctx.check("uninstall-keeps-person-data", argv.every((x) => !/--state|--workspace|--all/.test(x)) && argv.some((x) => x.includes("--service")), argv)
  ctx.check("service-separate-from-install", L.planOperation(a, "service", c).status === "planned" && !install.steps.some((s) => s.run.includes("gateway")), null)
  ctx.check("auth-is-persons-step", (await L.applyOperation(a, "auth", c)).status === "needs-auth", null)
  // An install over a copy another manager put there is a conflict, never a second copy.
  const seen = foreignOwner ? { installed: true, route: { manager: "homebrew", realPath: "/opt/homebrew/bin/openclaw", version: "2026.9.1" } } : { installed: false }
  const pf = await L.preflight(a, "install", { ...c, env: { PATH: path.dirname(process.execPath) } }, { version: VERSION }, seen)
  ctx.check("install-not-blocked", pf.status !== "blocked" || pf.blocked.code === "missing-manager", pf.blocked ?? null)
  await ctx.run(process.execPath, ["-e", "process.exit(0)"])
}

export async function happy(ctx) { await fixture(ctx, { foreignOwner: false }) }

export async function failure(ctx) {
  await fixture(ctx, { foreignOwner: true })
  ctx.expectFail(["install-not-blocked"])
}

export const LIVE_DRIVER = [
  'import { existsSync } from "node:fs"',
  'import { spawn, execFileSync } from "node:child_process"',
  'import os from "node:os"',
  'import path from "node:path"',
  'const [appUrl, variant, version] = process.argv.slice(2)',
  'const L = await import(appUrl + "src/lifecycle.mjs")',
  'const { builtinRegistry } = await import(appUrl + "src/inventory.mjs")',
  'const O = await import(appUrl + "adapters/openclaw/adapter.mjs")',
  'const home = os.homedir()',
  'const registry = await builtinRegistry()',
  'const system = "/usr/local/bin:/usr/bin:/bin"',
  'const ctx = { platform: process.platform, arch: process.arch, home, env: { ...process.env, PATH: system } }',
  'const out = { variant }',
  'const slim = (r) => ({ status: r.status, code: r.code ?? null, summary: String(r.summary ?? "").slice(0, 400) })',
  'const units = () => execFileSync("systemctl", ["--user", "list-unit-files", "--no-pager", "--no-legend"], { encoding: "utf8" })',
  'try {',
  '  out.node = slim(await L.applyOperation(registry.get("node"), "install", ctx, { version: "24.22.1" }))',
  '  ctx.env.PATH = path.join(home, ".local", "share", "agenv", "tools", "node", "v24.22.1", "bin") + ":" + system',
  '  if (variant === "failure") execFileSync("/bin/sh", [path.join(path.dirname(new URL(import.meta.url).pathname), "plant.sh")])',
  '  const a = registry.get("openclaw")',
  '  if (variant === "failure") out.badInstall = slim(await L.applyOperation(a, "install", ctx, { version: "0.0.0" }))',
  '  out.install = slim(await L.applyOperation(a, "install", ctx, { version }))',
  '  out.afterInstall = await a.detect(ctx)',
  '  out.start = slim(await L.applyOperation(a, "service", ctx, { state: "running" }))',
  '  out.healthRunning = await O.gatewayHealth(ctx)',
  '  out.stop = slim(await L.applyOperation(a, "service", ctx, { state: "stopped" }))',
  '  out.healthStopped = await O.gatewayHealth(ctx)',
  '  out.uninstall = slim(await L.applyOperation(a, "uninstall", ctx, {}))',
  '  out.after = (await a.detect(ctx)).installed',
  '  out.unitsAfter = units()',
  '  out.stateKept = existsSync(path.join(home, ".openclaw", "openclaw.json"))',
  '} catch (e) { out.error = String(e?.stack ?? e) }',
  'console.log(JSON.stringify(out))',
].join("\n")

export async function live(ctx, target) {
  const { pickGuest } = await import("../helpers/lab.mjs")
  const { lockGuest, stage } = await import("../adapters/guest-run.mjs")
  const guest = pickGuest(target.guest)
  if (!guest) return ctx.inconclusive("no registered guest named " + target.guest)
  if (guest.os !== "linux") return ctx.inconclusive("this live case installs Node through the tarball route, which agenv has on macOS and Linux only")
  const lock = lockGuest(guest.name, name)
  if (!lock.held) return ctx.inconclusive("guest " + guest.name + " is locked by another run (" + lock.file + ")")
  try {
    // The failure plant: an unrelated systemd user unit uninstall must leave alone.
    const { writeFileSync } = await import("node:fs")
    const plant = path.join(ctx.tmp("plant"), "plant.sh")
    // umask 077: a plant made under Ubuntu's 0002 would itself make ~/.config group-writable.
    writeFileSync(plant, "umask 077\nmkdir -p ~/.config/systemd/user\nprintf '[Service]\\nExecStart=/bin/sleep 600\\n' > ~/.config/systemd/user/unrelated-claw.service\nsystemctl --user daemon-reload\nsystemctl --user start unrelated-claw.service\n")
    const g = await stage(ctx, guest, { driver: LIVE_DRIVER, extra: [async () => ({ src: plant, dest: "plant.sh" })] })
    if (!g) return
    const r = await g.run([g.url("app") + "/", target.variant, VERSION])
    const out = r.out ?? {}
    ctx.check("driver-reported", r.out !== null && !out.error, out.error ?? r.stderr)
    ctx.check("installed-pinned-version", out.install?.status === "changed" && out.afterInstall?.route?.version === VERSION, out.install)
    ctx.check("installed-is-not-running", out.afterInstall?.reachable === false, { reachable: out.afterInstall?.reachable })
    ctx.check("service-healthy-after-start", out.start?.status === "changed" && out.healthRunning?.ok === true, { start: out.start, health: out.healthRunning })
    ctx.check("stop-ends-health", out.stop?.status === "changed" && out.healthStopped?.ok === false, out.stop)
    ctx.check("uninstall-removes-service-and-cli", out.uninstall?.status === "changed" && out.after === false && !/openclaw-gateway/.test(out.unitsAfter ?? ""), { uninstall: out.uninstall, installed: out.after })
    ctx.check("person-state-kept", out.stateKept === true, null)
    if (target.variant === "failure") {
      ctx.check("unrelated-service-kept", /unrelated-claw\.service/.test(out.unitsAfter ?? ""), out.unitsAfter)
      // An unpublished version must fail and leave nothing that the real install then trips over.
      ctx.check("unpublished-version-installs", out.badInstall?.status === "changed", out.badInstall)
      ctx.check("unpublished-version-named", out.badInstall?.status === "failed", out.badInstall)
      ctx.expectFail(["unpublished-version-installs"])
    }
  } finally { lock.release() }
}

