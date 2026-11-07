// Task 25: CLIProxyAPI installed from its real release archives into a disposable owned root, run
// behind the stable entry, updated in place and removed. A driver process runs the shipped adapter
// and prints what it observed. Tier F starts the entry's shim directly instead of registering it
// with the host's service manager, so the developer machine's scheduler is never touched; the live
// variant registers it for real inside a clean guest.
// Happy: install 8.0.52, start, update to 8.0.53, restart, uninstall. Failure plants a pointer at a
// removed version and a foreign listener on the port: starting must fail on the first and report the
// second with its pid while leaving it alive; repair and release then recover.
import { createHash } from "node:crypto"
import { mkdirSync, writeFileSync } from "node:fs"
import net from "node:net"
import os from "node:os"
import path from "node:path"
import { pathToFileURL } from "node:url"
import { ROOT } from "../helpers/harness.mjs"

export const name = "cli-proxy-api"
export const tier = "F"

// Digests copied from each release's checksums.txt (v8.0.52 and v8.0.53, read 2026-11-03).
const ASSETS = {
  "8.0.52": { "win32-x64": "395324dd124bd657bccd5fdf06119587cd7c87bddacff191d5f45431e8f08d23", "win32-arm64": "a487322a50ecf83b8184b4fb07ec87b686d3211ea89f9baffe0498be8cb2a999", "linux-x64": "4f8855647b3107b83e6b4a2d9418f95d8c53c57827b7f0910cf5ee9c849ff88b", "linux-arm64": "1f231e6a76f1324b48f9712066b88e81f6de3fe21b29ce897069c36242510eb7", "darwin-x64": "a9f91c8ae68536b43a6e34178bcc9bd3233c4f684e4b83015ca331eebf5292bb", "darwin-arm64": "2294797c40ca0dffb89984e88efb242378cd538f3086ab301ad733c7c0c151c9" },
  "8.0.53": { "win32-x64": "556e01f46b134498e9a541872ea36d40af4bdcec2ddd323a47a250eff6238734", "win32-arm64": "5b22ad2a76ec590801d51df2f5c7e7a47853f7ebc3a1b65f06d1ebec766e28c7", "linux-x64": "96bdc1ec195adc23baae6eb0413a9dce2fdccf03c0d3fd290e91aa8812e2a70d", "linux-arm64": "b68ecfef89a0ce576332742ae5435353fb64dc28d93f9d1ca93d50385a942989", "darwin-x64": "7105389234f1b2cb7c045a52b3c2d3eced83fed8de1228567759817a0c8c6b2d", "darwin-arm64": "24a9116a9be459e9d1df5a9792eca17f04c0bb8505584d40c5b255565d07186f" },
}

export async function pinned(version, platform, arch) {
  const { assetName } = await import(pathToFileURL(path.join(ROOT, "adapters", "cli-proxy-api", "adapter.mjs")).href)
  const file = assetName(version, platform, arch)
  return { version, download: { url: "https://github.com/router-for-me/CLIProxyAPI/releases/download/v" + version + "/" + file, sha256: ASSETS[version][platform + "-" + arch], file } }
}

export const DRIVER = String.raw`
import { spawn } from "node:child_process"
import { createHash } from "node:crypto"
import { existsSync, readFileSync } from "node:fs"
import os from "node:os"
// Run as -e (tier F) the arguments start at argv[1]; run as a pushed driver.mjs (live) at argv[2].
const argv = process.argv.slice(process.argv[1]?.endsWith("driver.mjs") ? 2 : 1)
const [modUrl, libUrl, mode, managerKind, root, homeArg, cacheDir, portText, oldJson, newJson] = argv
const home = homeArg === "HOME" ? os.homedir() : homeArg
const m = await import(modUrl)
const L = await import(libUrl)
const port = Number(portText)
// Releases arrive base64-encoded: a guest command line through PowerShell remoting drops JSON quotes.
const dec = (s) => JSON.parse(Buffer.from(s, "base64").toString())
const oldRel = dec(oldJson), newRel = dec(newJson)
const win = process.platform === "win32"
let registers = 0
const direct = (ctx) => ({
  async register() { registers++; return { status: "satisfied", exit: 0 } },
  async start() {
    const l = m.layoutFor(ctx)
    const c = win ? spawn(process.env.ComSpec, ["/d", "/c", l.shim], { detached: true, windowsHide: true, stdio: "ignore" }) : spawn("/bin/sh", [l.shim], { detached: true, windowsHide: true, stdio: "ignore" })
    c.unref()
    return { status: "satisfied", exit: 0 }
  },
  async query() { return { status: "satisfied", exit: 0 } },
  async unregister() { return { status: "satisfied", exit: 0 } },
})
// Only system directories on PATH, so a copy installed on the machine running the case is never read.
const PATH = win ? process.env.SystemRoot + "\\System32;" + process.env.SystemRoot + "\\System32\\WindowsPowerShell\\v1.0" : "/usr/bin:/bin:/usr/sbin:/sbin"
const env = { ...process.env, PATH, Path: undefined, HOME: home, USERPROFILE: home }
delete env.Path
// Tier F launches the shim itself; live hands the entry to the guest's real service manager.
const ctx = { platform: process.platform, arch: process.arch, env, home, installRoot: root, cacheDir, ...(managerKind === "direct" ? { serviceManager: direct } : {}) }
const config = home + (win ? "\\" : "/") + ".cli-proxy-api" + (win ? "\\" : "/") + "config.yaml"
const digest = (f) => existsSync(f) ? createHash("sha256").update(readFileSync(f)).digest("hex") : null
const slim = (r) => ({ status: r.status, summary: r.summary ?? null, detail: r.detail ?? null, version: r.after?.route?.version ?? null })
const get = async () => { try { return (await fetch("http://127.0.0.1:" + port + "/", { signal: AbortSignal.timeout(5000) })).status } catch (e) { return String(e.cause?.code ?? e.message) } }
const op = (name, inputs = {}) => L.applyOperation(m.adapter, name, ctx, { config, port, ...inputs })
const out = { mode, configBefore: digest(config) }
const alive = (pid) => { try { process.kill(pid, 0); return true } catch { return false } }
// agenv registers no macOS entry yet, so there the service operation must answer unsupported.
const services = process.platform !== "darwin"
try {
  out.install = slim(await op("install", oldRel))
  if (!services) out.serviceOnThisOs = slim(await op("service", { state: "running" }))
  if (mode === "failure") {
    await L.runSteps([{ write: { path: m.layoutFor(ctx).pointer, text: "9.9.9\n" } }], ctx)
    const stale = await m.detect(ctx)
    out.detectStale = stale.ambiguities
    out.staleRuns = stale.executable === true
    if (services) out.staleStart = slim(await op("service", { state: "running", startTimeoutMs: 8000 }))
    out.repair = slim(await op("repair"))
    out.pointerAfterRepair = m.readPointer(ctx)
  } else out.staleRuns = (await m.detect(ctx)).executable === true
  if (mode === "failure" && services) {
    const holder = spawn(process.execPath, ["-e", "require('net').createServer().listen(" + port + ", '127.0.0.1'); setTimeout(() => {}, 600000)"], { stdio: "ignore", windowsHide: true })
    await new Promise((r) => setTimeout(r, 1500))
    out.holderPid = holder.pid
    out.foreignStart = slim(await op("service", { state: "running" }))
    out.holderAlive = alive(holder.pid)
    holder.kill("SIGKILL")
    await new Promise((r) => setTimeout(r, 1000))
  }
  if (services) {
    out.start = slim(await op("service", { state: "running" }))
    out.http1 = await get()
  }
  out.definition1 = digest(m.layoutFor(ctx).definitionFile)
  if (mode === "happy") {
    out.update = slim(await op("update", newRel))
    if (services) out.http2 = await get()
    out.definition2 = digest(m.layoutFor(ctx).definitionFile)
    const d = await m.detect(ctx)
    out.versionAfterUpdate = d.route?.version ?? null
    out.versionsKept = d.owned.versions
  }
  out.registers = managerKind === "direct" ? registers : null
  if (managerKind === "system") {
    const q = await m.systemManager(ctx).query()
    out.registeredBeforeUninstall = q.status === "satisfied"
  }
  out.uninstall = slim(await op("uninstall"))
  const after = await m.detect(ctx)
  out.ownedAfter = after.owned
  out.http3 = await get()
  if (managerKind === "system") out.registeredAfterUninstall = (await m.systemManager(ctx).query()).status === "satisfied"
} catch (e) {
  out.error = String(e?.stack ?? e)
} finally {
  try { await op("service", { state: "absent" }) } catch {}
}
out.configAfter = digest(config)
out.authDirKept = existsSync(home + (win ? "\\" : "/") + ".cli-proxy-api")
console.log(JSON.stringify(out))
`

const b64 = (v) => Buffer.from(JSON.stringify(v)).toString("base64")

async function freePort() {
  return new Promise((resolve) => { const s = net.createServer().listen(0, "127.0.0.1", () => { const p = s.address().port; s.close(() => resolve(p)) }) })
}

function writeConfig(home, port) {
  const dir = path.join(home, ".cli-proxy-api")
  mkdirSync(dir, { recursive: true })
  const text = ["config-version: 8", "server:", '  host: "127.0.0.1"', "  port: " + port, "management:", "  allow-remote: false", "  disable-control-panel: true", "oauth:", '  auth-dir: "' + dir.replaceAll("\\", "/") + '"', ""].join("\n")
  writeFileSync(path.join(dir, "config.yaml"), text)
  return createHash("sha256").update(text).digest("hex")
}

async function drive(ctx, mode) {
  const root = ctx.tmp("owned")
  const home = ctx.home
  const port = await freePort()
  const configDigest = writeConfig(home, port)
  const rel = (v) => pinned(v, process.platform, process.arch)
  const args = ["--input-type=module", "-e", DRIVER, pathToFileURL(path.join(ROOT, "adapters", "cli-proxy-api", "adapter.mjs")).href, pathToFileURL(path.join(ROOT, "src", "lifecycle.mjs")).href, mode, "direct", root, home, path.join(os.tmpdir(), "agenv-qa-cache"), String(port), b64(await rel("8.0.52")), b64(await rel("8.0.53"))]
  const r = await ctx.run(process.execPath, args, { env: ctx.env(), timeoutMs: 420_000 })
  let out = null
  try { out = JSON.parse(r.stdout.toString().trim().split("\n").pop()) } catch {}
  ctx.check("driver-reported", out !== null && !out.error, out?.error ?? r.stderr.toString().slice(-500))
  return { out: out ?? {}, configDigest }
}

const macos = (out) => out.serviceOnThisOs !== undefined

function common(ctx, out, configDigest) {
  ctx.check("installed-pinned-version", out.install?.status === "changed" && out.install?.version === "8.0.52", out.install)
  ctx.check("selected-version-runs", out.staleRuns === true, null)
  ctx.check("uninstall-removes-owned-files", out.uninstall?.status === "changed" && out.ownedAfter?.versions?.length === 0 && out.ownedAfter?.shim === false, { uninstall: out.uninstall, owned: out.ownedAfter })
  ctx.check("person-config-and-auth-kept", out.configBefore === configDigest && out.configAfter === configDigest && out.authDirKept === true, { before: out.configBefore, after: out.configAfter, authDirKept: out.authDirKept })
  if (macos(out)) ctx.check("service-unsupported-on-macos", out.serviceOnThisOs.status === "unsupported" && /launchd/.test(out.serviceOnThisOs.summary), out.serviceOnThisOs)
  else ctx.check("uninstall-stops-owned-listener", typeof out.http3 !== "number", out.http3)
}

function judgeHappy(ctx, out, configDigest, { live = false } = {}) {
  common(ctx, out, configDigest)
  const mac = macos(out)
  if (!mac) ctx.check("service-listens-with-selected-config", out.start?.status === "changed" && out.http1 === 200, { start: out.start, http: out.http1 })
  ctx.check("update-survives-next-start", out.update?.status === "changed" && out.versionAfterUpdate === "8.0.53" && (mac || out.http2 === 200), { update: out.update, version: out.versionAfterUpdate, http: out.http2 })
  if (live) ctx.check("registered-then-removed", out.registeredBeforeUninstall === true && out.registeredAfterUninstall === false, { before: out.registeredBeforeUninstall, after: out.registeredAfterUninstall })
  if (!mac) ctx.check("update-keeps-registration", (live || out.registers === 1) && out.definition1 !== null && out.definition1 === out.definition2, { registers: out.registers })
  ctx.notRun("account-kept-after-idle", "Arcadia a35aba2 needs a signed-in provider account in the proxy; agenv never signs in for the person (needs-auth)")
}

export async function happy(ctx) {
  const { out, configDigest } = await drive(ctx, "happy")
  judgeHappy(ctx, out, configDigest)
}

function judgeFailure(ctx, out, configDigest) {
  common(ctx, out, configDigest)
  ctx.check("stale-pointer-detected", (out.detectStale ?? []).some((a) => a.kind === "stale-pointer"), out.detectStale)
  ctx.check("repair-repoints-existing-version", out.repair?.status === "changed" && out.pointerAfterRepair === "8.0.52", { repair: out.repair, pointer: out.pointerAfterRepair })
  if (macos(out)) return ctx.expectFail(["selected-version-runs"])
  ctx.check("stale-pointer-starts", out.staleStart?.status === "changed", out.staleStart)
  ctx.check("port-free-start", out.foreignStart?.status === "changed", out.foreignStart)
  ctx.check("foreign-holder-named", out.foreignStart?.status === "conflict" && String(out.foreignStart?.summary).includes("pid " + out.holderPid), out.foreignStart)
  ctx.check("foreign-holder-left-running", out.holderAlive === true, null)
  ctx.check("starts-after-port-released", out.start?.status === "changed" && out.http1 === 200, { start: out.start, http: out.http1 })
  ctx.expectFail(["port-free-start", "selected-version-runs", "stale-pointer-starts"])
}

export async function failure(ctx) {
  const { out, configDigest } = await drive(ctx, "failure")
  judgeFailure(ctx, out, configDigest)
}

// Live: a restored clean guest, the guest's own service manager (systemd user unit or Task
// Scheduler), the release archives pushed into the download cache so the guest needs no network.
export async function live(ctx, target) {
  const { pickGuest } = await import("../helpers/lab.mjs")
  const { lockGuest, stage } = await import("../adapters/guest-run.mjs")
  const { download } = await import("../../src/download.mjs")
  const guest = pickGuest(target.guest)
  if (!guest) return ctx.inconclusive("no registered guest named " + target.guest)
  const lock = lockGuest(guest.name, name)
  if (!lock.held) return ctx.inconclusive("guest " + guest.name + " is locked by another run (" + lock.file + ")")
  try {
    const platform = guest.os === "windows" ? "win32" : "linux"
    const rels = { old: await pinned("8.0.52", platform, "x64"), new: await pinned("8.0.53", platform, "x64") }
    const cache = path.join(os.tmpdir(), "agenv-qa-cache")
    const extra = [rels.old, rels.new].map((r) => async () => ({ src: (await download({ url: r.download.url, sha256: r.download.sha256, cacheDir: cache })).path, dest: "cache/" + r.download.sha256 }))
    const g = await stage(ctx, guest, { driver: DRIVER, extra })
    if (!g) return
    const port = 18317 + Math.floor(Math.random() * 1000)
    const configDigest = await guestConfig(ctx, g, port)
    const r = await g.run([g.url("app", "adapters", "cli-proxy-api", "adapter.mjs"), g.url("app", "src", "lifecycle.mjs"), target.variant, "system", g.join("owned"), "HOME", g.join("cache"), String(port), b64(rels.old), b64(rels.new)])
    ctx.check("driver-reported", r.out !== null && !r.out.error, r.out?.error ?? r.stderr)
    const out = r.out ?? {}
    if (target.variant === "failure") judgeFailure(ctx, out, configDigest)
    else judgeHappy(ctx, out, configDigest, { live: true })
  } finally {
    lock.release()
  }
}

// The guest's own home, as the guest names it, so the config lands where the driver (os.homedir()) reads it.
async function guestConfig(ctx, g, port) {
  const text = ["config-version: 8", "server:", '  host: "127.0.0.1"', "  port: " + port, "management:", "  allow-remote: false", "  disable-control-panel: true", "oauth:", '  auth-dir: "~/.cli-proxy-api"', ""].join("\n")
  const b64 = Buffer.from(text).toString("base64")
  const { ps } = await import("../adapters/guest-run.mjs")
  const w = g.win
    ? await g.sh(ps("$d = Join-Path $env:USERPROFILE '.cli-proxy-api'; New-Item -ItemType Directory -Force $d | Out-Null; [IO.File]::WriteAllBytes((Join-Path $d 'config.yaml'), [Convert]::FromBase64String('" + b64 + "')); 'ok'"))
    : await g.sh(["/bin/sh", "-c", "mkdir -p \"$HOME/.cli-proxy-api\" && printf %s " + b64 + " | base64 -d > \"$HOME/.cli-proxy-api/config.yaml\" && echo ok"])
  ctx.check("guest-config-written", w?.exit === 0, { exit: w?.exit })
  return createHash("sha256").update(text).digest("hex")
}
