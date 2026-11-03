// Task 29: Grok Build. Tier F reads the plan for every operation (install and update pinned, sign-in
// the person's, uninstall unsupported with its source) and runs the install's script step against a
// local server: the pinned bytes run, altered bytes are refused before anything executes. It reaches
// no xAI server, so CI stays deterministic when xAI changes its script. Live (Linux guest) checks the
// pins against the scripts xAI serves today, installs the pinned version, and launches grok without
// a credential, which must not answer.
import { createHash } from "node:crypto"
import http from "node:http"
import path from "node:path"
import { pathToFileURL } from "node:url"
import { ROOT } from "../helpers/harness.mjs"

export const name = "grok-build"
export const tier = "F"
const VERSION = "1.0.70"
const mod = (f) => import(pathToFileURL(path.join(ROOT, f)).href)

async function fixture(ctx, { tamper }) {
  const { adapters } = await mod("adapters/grok-build/adapter.mjs")
  const L = await mod("src/lifecycle.mjs")
  const a = adapters[0]
  // A stand-in installer whose pinned digest is known; the tampered variant serves other bytes.
  const win = process.platform === "win32"
  const marker = path.join(ctx.tmp("ran"), "ran")
  const pinnedBody = win ? "Set-Content -LiteralPath '" + marker + "' -Value $args[0]" : 'printf %s "$1" > "' + marker + '"'
  const served = tamper ? pinnedBody + "\n# altered" : pinnedBody
  const server = http.createServer((req, res) => res.end(served))
  await new Promise((r) => server.listen(0, "127.0.0.1", r))
  try {
    const step = { script: { url: "http://127.0.0.1:" + server.address().port + "/install", sha256: createHash("sha256").update(pinnedBody).digest("hex"), shell: win ? "powershell" : "bash", args: [VERSION] } }
    const ran = await L.runSteps([step], { platform: process.platform, home: ctx.home, env: process.env, cacheDir: ctx.tmp("cache") }).then(() => "ran", (e) => e.code ?? e.message)
    const { existsSync, readFileSync } = await import("node:fs")
    ctx.check("pinned-script-runs-with-version", ran === "ran" && existsSync(marker) && readFileSync(marker, "utf8").trim() === VERSION, { ran })
    ctx.check("altered-script-never-runs", !existsSync(marker) || ran === "ran", { ran })
    await ctx.run(process.execPath, ["-e", "process.exit(0)"])
  } finally { server.close() }
  for (const platform of ["linux", "darwin", "win32"]) {
    const plan = L.planOperation(a, "install", { platform, home: ctx.home }, { version: VERSION })
    const step = plan.steps?.[0]?.script
    ctx.check("install-pinned-on-" + platform, plan.status === "planned" && step?.args?.[0] === VERSION && step.shell === (platform === "win32" ? "powershell" : "bash") && plan.steps[1]?.pathAdd === path.join(ctx.home, ".grok", "bin"), plan)
  }
  const unpinned = await L.preflight(a, "install", { platform: "linux", home: ctx.home }, { version: tamper ? "latest" : VERSION }, { installed: false })
  ctx.check("install-needs-exact-version", unpinned.status === "planned", unpinned.blocked ?? null)
  ctx.check("auth-is-persons-step", (await L.applyOperation(a, "auth", { platform: "linux" })).status === "needs-auth", null)
  const un = L.planOperation(a, "uninstall", { platform: "linux" })
  ctx.check("uninstall-unsupported-with-source", un.status === "unsupported" && /docs\.x\.ai/.test(un.source), un)
}

export async function happy(ctx) { await fixture(ctx, { tamper: false }) }

export async function failure(ctx) {
  await fixture(ctx, { tamper: true })
  ctx.expectFail(["install-needs-exact-version", "pinned-script-runs-with-version"])
}

export const LIVE_DRIVER = [
  'import os from "node:os"',
  'const [appUrl, variant, version] = process.argv.slice(2)',
  'const L = await import(appUrl + "src/lifecycle.mjs")',
  'const { adapters } = await import(appUrl + "adapters/grok-build/adapter.mjs")',
  'const a = adapters[0]',
  'const ctx = { platform: process.platform, arch: process.arch, home: os.homedir(), env: { ...process.env, PATH: "/usr/local/bin:/usr/bin:/bin", SHELL: "/bin/bash" } }',
  'const out = { variant }',
  'const slim = (r) => ({ status: r.status, code: r.code ?? null, summary: String(r.summary ?? "").slice(0, 500) })',
  'try {',
  '  out.install = slim(await L.applyOperation(a, "install", ctx, { version }))',
  '  ctx.env.PATH = os.homedir() + "/.grok/bin:" + ctx.env.PATH',
  '  const d = await a.detect(ctx)',
  '  out.detect = { installed: d.installed, executable: d.executable, version: d.route?.version ?? null, manager: d.route?.manager ?? null }',
  '  const q = await L.runArgv(["grok", "-p", "hello", "--output-format", "streaming-json"], ctx, { timeoutMs: 60_000, env: { XAI_API_KEY: "" } }).catch((e) => ({ exit: null, stdout: { text: "" }, stderr: { text: e.message } }))',
  '  out.unauthenticated = { exit: q.exit, tail: (q.stderr.text + q.stdout.text).slice(-300) }',
  '  out.uninstall = slim(await L.applyOperation(a, "uninstall", ctx, {}))',
  '} catch (e) { out.error = String(e?.stack ?? e) }',
  'console.log(JSON.stringify(out))',
].join("\n")

export async function live(ctx, target) {
  const { pickGuest } = await import("../helpers/lab.mjs")
  const { lockGuest, stage } = await import("../adapters/guest-run.mjs")
  const guest = pickGuest(target.guest)
  if (!guest) return ctx.inconclusive("no registered guest named " + target.guest)
  if (guest.os !== "linux") return ctx.inconclusive("the Windows route runs xAI's PowerShell script, which this case drives on Linux only so far")
  const lock = lockGuest(guest.name, name)
  if (!lock.held) return ctx.inconclusive("guest " + guest.name + " is locked by another run (" + lock.file + ")")
  try {
    const { SCRIPTS } = await mod("adapters/grok-build/adapter.mjs")
    const served = {}
    for (const [k, s] of Object.entries(SCRIPTS)) served[k] = createHash("sha256").update(Buffer.from(await (await fetch(s.url)).arrayBuffer())).digest("hex")
    ctx.check("published-scripts-match-pins", Object.keys(SCRIPTS).every((k) => served[k] === SCRIPTS[k].sha256), served)
    const g = await stage(ctx, guest, { driver: LIVE_DRIVER })
    if (!g) return
    // The failure variant asks for a version xAI never published.
    const r = await g.run([g.url("app") + "/", target.variant, target.variant === "failure" ? "0.0.0" : VERSION])
    const out = r.out ?? {}
    ctx.check("driver-reported", r.out !== null && !out.error, out.error ?? r.stderr)
    ctx.check("installed-pinned-version", out.install?.status === "changed" && out.detect?.version === VERSION, out)
    ctx.check("owner-named", out.detect?.manager === "grok-installer", out.detect)
    ctx.check("no-credential-no-inference", out.unauthenticated?.exit !== 0, out.unauthenticated)
    ctx.check("uninstall-unsupported", out.uninstall?.status === "unsupported", out.uninstall)
    if (target.variant === "failure") {
      ctx.check("missing-version-named", out.install?.status === "failed" && /exited/.test(out.install?.summary), out.install)
      ctx.expectFail(["installed-pinned-version", "owner-named"])
    }
  } finally { lock.release() }
}

