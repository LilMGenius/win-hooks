// Task 26: opencodex is installed only when a profile selects it, and a selected profile proves the
// route Codex takes next. Tier F installs the real npm package into a disposable prefix and reads
// its version; it never starts the proxy or runs ocx's service, stop or uninstall commands, because
// those find and act on any opencodex already running on the machine. Route judgment reads a
// config.toml written the way opencodex's injector writes it (src/codex/inject/config-toml.ts) and a
// /healthz served on a free port. Failure plants a direct profile whose Codex is routed through a
// proxy, a selected profile whose Codex is direct, and a selected endpoint that does not answer.
import { mkdirSync, writeFileSync, readFileSync } from "node:fs"
import http from "node:http"
import path from "node:path"
import { pathToFileURL } from "node:url"
import { ROOT } from "../helpers/harness.mjs"

export const name = "opencodex"
export const tier = "F"
const VERSION = "2.97.0"
const win = process.platform === "win32"

export function injected(port) {
  return ['model_provider = "opencodex"', "", "# opencodex routing", "[model_providers.opencodex]", 'name = "OpenCodex"', 'base_url = "http://127.0.0.1:' + port + '/v1"', 'wire_api = "responses"', "requires_openai_auth = true", ""].join("\n")
}

async function serve() {
  const s = http.createServer((req, res) => { res.writeHead(req.url === "/healthz" ? 200 : 404); res.end("ok") })
  await new Promise((r) => s.listen(0, "127.0.0.1", r))
  return s
}

async function mod(file) { return import(pathToFileURL(path.join(ROOT, file)).href) }

async function install(ctx) {
  const prefix = ctx.tmp("prefix")
  const { adapters } = await mod("adapters/opencodex/adapter.mjs")
  const L = await mod("src/lifecycle.mjs")
  const bin = win ? prefix : path.join(prefix, "bin")
  // PATH holds the prefix, Node and system directories only, so a copy on the host is never read.
  const system = win ? [process.env.SystemRoot + "\\System32"] : ["/usr/bin", "/bin"]
  const env = { ...ctx.env(), npm_config_prefix: prefix, PATH: [bin, path.dirname(process.execPath), ...system].join(path.delimiter) }
  delete env.Path
  // A fresh launch here is the prefix itself: tier F never edits the host's login PATH. A shim the
  // launcher cannot read is reported with its first lines, so the receipt shows which shim form it was.
  const { readFileSync: read } = await import("node:fs")
  const { whichAll } = await mod("src/adapters.mjs")
  const lctx = { platform: process.platform, home: ctx.home, env, freshWhich: async (command) => (await whichAll(command, { env, platform: process.platform }))[0] ?? null, freshLaunch: async (command) => {
    const shim = path.join(bin, command + (win ? ".cmd" : ""))
    try {
      const r = await L.runArgv([shim, "--version"], { platform: process.platform, env })
      return r.status === "satisfied" ? { status: "satisfied", selected: shim, versionText: r.stdout.text } : { status: "failed", reason: "ocx --version exited " + r.exit }
    } catch (e) {
      let head = ""
      try { head = read(shim, "utf8").split(/\r?\n/).slice(0, 12).join(" | ") } catch {}
      return { status: "failed", reason: (e.code ?? "error") + " " + e.message + " :: " + head }
    }
  } }
  const out = await L.applyOperation(adapters[0], "install", lctx, { version: VERSION })
  const after = await adapters[0].detect(lctx)
  // The installed entry point, run as a recorded process: what the package put on disk answers.
  const entry = path.join(prefix, win ? "" : "lib", "node_modules", "@bitkyc08", "opencodex", "bin", "ocx.mjs")
  const v = await ctx.run(process.execPath, [entry, "--version"], { env, expectExit: "any" })
  ctx.check("installed-entry-reports-version", v.stdout.toString().includes(VERSION), v.stdout.toString().slice(0, 200))
  return { out, after }
}

async function directProfileUntouched(ctx) {
  const { builtinRegistry } = await mod("src/inventory.mjs")
  const { planTools } = await mod("src/lifecycle.mjs")
  const registry = await builtinRegistry()
  const entries = await planTools({ registry, profile: { tools: [{ id: "codex" }] }, inventory: { tools: [{ id: "codex", installed: true, route: { version: null } }] }, ctx: { platform: process.platform, home: ctx.home, env: { PATH: "" } } })
  return entries.map((e) => e.id)
}

function codexHome(ctx, text) {
  const dir = ctx.tmp("codex")
  if (text !== null) writeFileSync(path.join(dir, "config.toml"), text)
  return dir
}

async function judge(ctx, { selected, config, port }) {
  const { judgeRoute, readCodexRoute, endpointFor } = await mod("adapters/opencodex/adapter.mjs")
  const dir = codexHome(ctx, config)
  const before = config === null ? null : readFileSync(path.join(dir, "config.toml"), "utf8")
  const route = readCodexRoute({ home: ctx.home, env: { CODEX_HOME: dir } })
  const verdict = await judgeRoute(route, { selected, endpoint: endpointFor({ port }) })
  const after = config === null ? null : readFileSync(path.join(dir, "config.toml"), "utf8")
  return { ...verdict, configUnchanged: before === after }
}

export async function happy(ctx) {
  const server = await serve()
  try {
    const port = server.address().port
    const { out, after } = await install(ctx)
    ctx.check("installed-pinned-version", out.status === "changed" && after.route?.version === VERSION, { status: out.status, summary: out.summary, version: after.route?.version })
    ctx.check("direct-profile-plans-no-opencodex", !(await directProfileUntouched(ctx)).includes("opencodex"), null)
    const direct = await judge(ctx, { selected: false, config: null, port })
    ctx.check("direct-profile-stays-direct", direct.status === "satisfied" && direct.route.kind === "direct", direct)
    const routed = await judge(ctx, { selected: true, config: injected(port), port })
    ctx.check("selected-route-reaches-proxy", routed.status === "satisfied" && routed.reachable === true && routed.configUnchanged, routed)
    ctx.notRun("service-and-uninstall", "ocx service, stop and uninstall act on any opencodex already running on the host; they run only in a clean guest (live)")
  } finally { server.close() }
}

export async function failure(ctx) {
  const server = await serve()
  try {
    const port = server.address().port
    const { out } = await install(ctx)
    ctx.check("installed-pinned-version", out.status === "changed", { status: out.status, summary: out.summary })
    const leaked = await judge(ctx, { selected: false, config: injected(port), port })
    ctx.check("direct-profile-stays-direct", leaked.status === "satisfied", leaked)
    ctx.check("leak-reported-as-conflict", leaked.status === "conflict" && /127\.0\.0\.1/.test(leaked.reason), leaked)
    const missing = await judge(ctx, { selected: true, config: null, port })
    ctx.check("selected-route-reaches-proxy", missing.status === "satisfied", missing)
    const dead = await judge(ctx, { selected: true, config: injected(1), port: 1 })
    ctx.check("unreachable-endpoint-answers", dead.status === "satisfied", dead)
    ctx.check("unreachable-named", dead.status === "failed" && /healthz did not answer/.test(dead.reason), dead)
    const wrong = await judge(ctx, { selected: true, config: injected(port), port: port + 1 })
    ctx.check("wrong-endpoint-named", wrong.status === "failed" && /not the selected/.test(wrong.reason), wrong)
    ctx.expectFail(["direct-profile-stays-direct", "selected-route-reaches-proxy", "unreachable-endpoint-answers"])
  } finally { server.close() }
}

// Live (Linux guest, network on): Node arrives through the node adapter's checked tarball route, as
// load would add it for opencodex; opencodex then installs through npm, its service starts through
// its own ocx service, configure points Codex at it with ocx ensure and back with ocx restore, and
// uninstall removes service and package while ~/.opencodex stays. Codex itself is task 23's adapter,
// so the guest carries only the ~/.codex directory opencodex writes the route into.
export const LIVE_DRIVER = String.raw`
import { existsSync, mkdirSync, readFileSync } from "node:fs"
import os from "node:os"
import path from "node:path"
const [appUrl, variant] = process.argv.slice(2)
const L = await import(appUrl + "src/lifecycle.mjs")
const { builtinRegistry } = await import(appUrl + "src/inventory.mjs")
const O = await import(appUrl + "adapters/opencodex/adapter.mjs")
const home = os.homedir()
const registry = await builtinRegistry()
const system = "/usr/local/bin:/usr/bin:/bin"
const ctx = { platform: process.platform, arch: process.arch, home, env: { ...process.env, PATH: system } }
const out = { variant }
const slim = (r) => ({ status: r.status, code: r.code ?? null, summary: String(r.summary ?? "").slice(0, 400) })
try {
  out.node = slim(await L.applyOperation(registry.get("node"), "install", ctx, { version: "24.22.1" }))
  ctx.env.PATH = path.join(home, ".local", "share", "agenv", "tools", "node", "v24.22.1", "bin") + ":" + system
  mkdirSync(path.join(home, ".codex"), { recursive: true })
  const oc = registry.get("opencodex")
  out.install = slim(await L.applyOperation(oc, "install", ctx, { version: "2.97.0" }))
  out.version = (await oc.detect(ctx)).route?.version ?? null
  out.service = slim(await L.applyOperation(oc, "service", ctx, { state: "running" }))
  const selectedPort = variant === "failure" ? 10199 : 10100
  out.configure = slim(await L.applyOperation(oc, "configure", ctx, { route: "proxy", port: selectedPort }))
  out.routeSelected = O.readCodexRoute(ctx)
  out.judgeSelected = await O.judgeRoute(out.routeSelected, { selected: true, endpoint: O.endpointFor({ port: selectedPort }) })
  if (variant === "failure") {
    out.stop = slim(await L.applyOperation(oc, "service", ctx, { state: "stopped" }))
    out.judgeStopped = await O.judgeRoute(O.readCodexRoute(ctx), { selected: true, endpoint: O.endpointFor({}) })
  }
  out.direct = slim(await L.applyOperation(oc, "configure", ctx, { route: "direct" }))
  out.routeDirect = O.readCodexRoute(ctx)
  out.uninstall = slim(await L.applyOperation(oc, "uninstall", ctx, {}))
  out.after = await oc.detect(ctx)
  out.stateKept = existsSync(path.join(home, ".opencodex"))
  out.health = await fetch("http://127.0.0.1:10100/healthz", { signal: AbortSignal.timeout(4000) }).then((r) => r.status, (e) => String(e.cause?.code ?? e.message))
} catch (e) { out.error = String(e?.stack ?? e) }
console.log(JSON.stringify(out))
`

export async function live(ctx, target) {
  const { pickGuest } = await import("../helpers/lab.mjs")
  const { lockGuest, stage } = await import("../adapters/guest-run.mjs")
  const guest = pickGuest(target.guest)
  if (!guest) return ctx.inconclusive("no registered guest named " + target.guest)
  if (guest.os !== "linux") return ctx.inconclusive("the opencodex live case installs Node through the tarball route, which agenv has on macOS and Linux only")
  const lock = lockGuest(guest.name, name)
  if (!lock.held) return ctx.inconclusive("guest " + guest.name + " is locked by another run (" + lock.file + ")")
  try {
    const g = await stage(ctx, guest, { driver: LIVE_DRIVER })
    if (!g) return
    const r = await g.run([g.url("app") + "/", target.variant])
    const out = r.out ?? {}
    ctx.check("driver-reported", r.out !== null && !out.error, out.error ?? r.stderr)
    ctx.check("node-prerequisite-installed", out.node?.status === "changed", out.node)
    ctx.check("installed-pinned-version", out.install?.status === "changed" && out.version === VERSION, { install: out.install, version: out.version })
    ctx.check("service-answers", out.service?.status === "changed", out.service)
    ctx.check("selected-route-reaches-proxy", out.configure?.status === "changed" && out.judgeSelected?.status === "satisfied", { configure: out.configure, judge: out.judgeSelected })
    ctx.check("direct-route-restored", out.direct?.status === "changed" && out.routeDirect?.kind === "direct", { direct: out.direct, route: out.routeDirect })
    ctx.check("uninstall-removes-package-keeps-state", out.uninstall?.status === "changed" && out.after?.installed === false && out.stateKept === true && typeof out.health !== "number", { uninstall: out.uninstall, installed: out.after?.installed, stateKept: out.stateKept, health: out.health })
    if (target.variant === "failure") {
      ctx.check("wrong-endpoint-named", out.judgeSelected?.status === "failed" && /not the selected/.test(out.judgeSelected?.reason), out.judgeSelected)
      // Stopping the service also restores native Codex, so the selected route is named as missing.
      ctx.check("stopped-proxy-named", out.judgeStopped?.status === "failed" && /healthz|built-in OpenAI route/.test(out.judgeStopped?.reason), out.judgeStopped)
      ctx.expectFail(["selected-route-reaches-proxy"])
    }
  } finally { lock.release() }
}
