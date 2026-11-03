// Task 22's Claude Code lifecycle as a repeatable case, run offline against a stand-in Claude Code
// and release server (test/fixtures/fake-claude.mjs). Happy: with the Claude desktop app's own
// claude first on PATH, detection reports it as a competing command, never starts it, and finds no
// Claude Code; a load then installs the native build checked against the release manifest, a
// fresh launch starts it at the pin, and auth reports the signed-in provider. Failure plants a
// copy npm owns (a collision), a stale copy a fresh launch still starts (a PATH that never moved),
// and a machine that is not signed in: none may be reported as a working Claude Code, and the
// sign-in must name the provider's recovery step without agenv touching the credential file.
import path from "node:path"
import { pathToFileURL } from "node:url"
import { ROOT } from "../helpers/harness.mjs"

export const name = "claude-code"
export const tier = "F"

const DRIVER = [
  "const [root, work, variant] = process.argv.slice(1)",
  "const u = (p) => new URL(p, root).href",
  "const fs = await import('node:fs'); const path = await import('node:path')",
  "const { builtinRegistry, loadSupport } = await import(u('src/inventory.mjs'))",
  "const { executorAdapter, planTools, preflight } = await import(u('src/lifecycle.mjs'))",
  "const { planLoad, applyLoad } = await import(u('src/load.mjs'))",
  "const { openJournal } = await import(u('src/journal.mjs'))",
  "const { authStatus } = await import(u('adapters/claude-code/adapter.mjs'))",
  "const { EXE, machine, releases } = await import(u('test/fixtures/fake-claude.mjs'))",
  "const registry = await builtinRegistry(); const cc = registry.get('claude-code')",
  "const out = {}",
  "const home = (n) => { const d = path.join(work, n); fs.mkdirSync(d, { recursive: true }); return d }",
  "const load = async (ctx, version) => {",
  "  const profile = { files: [], dirs: [], tools: [{ id: 'claude-code', version }] }",
  "  const entries = await planTools({ registry, profile, inventory: null, ctx })",
  "  const planned = planLoad({ dataRoot: ctx.home, profile, home: ctx.home, toolPlan: entries, support: loadSupport() })",
  "  const stateRoot = path.join(ctx.home, 'state')",
  "  const run = await applyLoad({ planned, approval: planned.digest, stateRoot, journal: openJournal({ stateRoot, home: ctx.home }), adapters: { 'claude-code': executorAdapter(cc, ctx) } })",
  "  return { plan: planned.plan.actions.map((a) => ({ op: a.action.operation, blocked: a.blocked?.code ?? null })), results: run.results.map((r) => ({ status: r.status, summary: r.evidence[0]?.summary })) }",
  "}",
  "if (variant === 'happy') {",
  "  const m = machine(home('happy'), { native: false, desktopFirst: true, mode: 'shim' })",
  "  const seen = await cc.detect(m.ctx)",
  "  out.detect = { installed: seen.installed, kinds: seen.ambiguities.map((a) => a.kind), desktopStarted: fs.existsSync(m.env.FAKE_MARK) }",
  "  const rel = releases('2.1.317')",
  "  const fresh = async () => { const f = path.join(m.nativeBin, EXE); return fs.existsSync(path.join(m.nativeBin, 'installed-version')) ? { status: 'satisfied', selected: f, versionText: '2.1.317 (Claude Code)' } : { status: 'failed', reason: 'a fresh launch does not find claude' } }",
  "  out.load = await load({ ...m.ctx, fetchImpl: rel.fetchImpl, cacheDir: path.join(m.home, 'cache'), freshLaunch: fresh }, '2.1.317')",
  "  out.installedVersion = fs.readFileSync(path.join(m.nativeBin, 'installed-version'), 'utf8')",
  "  out.manifestRead = rel.requests.some((r) => r.endsWith('/2.1.317/manifest.json'))",
  "  const signedIn = machine(home('auth-ok'), { extra: { FAKE_LOGGED_IN: '1' } })",
  "  out.auth = await authStatus(signedIn.ctx, path.join(signedIn.nativeBin, EXE))",
  "} else {",
  "  const npm = machine(home('npm'), { mode: 'shim' })",
  "  const npmCopy = { installed: true, route: { manager: 'npm', realPath: path.join(npm.home, 'npm', 'node_modules', '@anthropic-ai', 'claude-code', 'cli.js'), version: '2.1.300' } }",
  "  const pf = await preflight(cc, 'update', npm.ctx, { version: '2.1.317' }, npmCopy)",
  "  out.collision = { status: pf.blocked?.status ?? 'planned', code: pf.blocked?.code ?? null }",
  "  const stale = machine(home('stale'), { native: false, mode: 'shim' })",
  "  const rel = releases('2.1.317')",
  "  out.stale = await load({ ...stale.ctx, fetchImpl: rel.fetchImpl, cacheDir: path.join(stale.home, 'cache'), freshLaunch: async () => ({ status: 'satisfied', selected: path.join(stale.home, 'old', EXE), versionText: '2.1.200 (Claude Code)' }) }, '2.1.317')",
  "  const signedOut = machine(home('auth'), { extra: { FAKE_LOGGED_IN: '0', FAKE_PROVIDER: 'bedrock' } })",
  "  fs.mkdirSync(path.join(signedOut.home, '.claude'), { recursive: true })",
  "  const cred = path.join(signedOut.home, '.claude', '.credentials.json'); fs.writeFileSync(cred, '{\"token\":\"AGENV_CANARY_' + 'CC9Z\"}')",
  "  const before = fs.readFileSync(cred, 'utf8')",
  "  out.auth = await authStatus(signedOut.ctx, path.join(signedOut.nativeBin, EXE))",
  "  out.credentialKept = fs.readFileSync(cred, 'utf8') === before && !JSON.stringify(out.auth).includes('CANARY')",
  "}",
  "console.log(JSON.stringify(out))",
].join("\n")

async function drive(ctx, variant) {
  const work = ctx.tmp("work")
  const r = await ctx.run(process.execPath, ["--input-type=module", "-e", DRIVER, pathToFileURL(ROOT + path.sep).href, work, variant], { env: ctx.env(), timeoutMs: 180_000 })
  return JSON.parse(r.stdout.toString().trim().split("\n").pop())
}

export async function happy(ctx) {
  const out = await drive(ctx, "happy")
  ctx.check("desktop-command-reported-not-started", out.detect.installed === false && out.detect.kinds.includes("desktop-command") && out.detect.desktopStarted === false, out.detect)
  ctx.check("native-install-planned", JSON.stringify(out.load.plan) === JSON.stringify([{ op: "install", blocked: null }]), out.load.plan)
  ctx.check("native-install-verified", out.load.results[0]?.status === "changed" && out.installedVersion === "2.1.317" && out.manifestRead, { results: out.load.results, installed: out.installedVersion })
  ctx.check("auth-observed", out.auth.status === "satisfied" && out.auth.provider === "firstParty" && out.auth.recovery === null, out.auth)
}

export async function failure(ctx) {
  const out = await drive(ctx, "failure")
  ctx.check("collision-installed-beside", out.collision.status === "planned", out.collision)
  ctx.check("collision-is-conflict", out.collision.status === "conflict" && out.collision.code === "foreign-install", out.collision)
  ctx.check("stale-path-counted-installed", out.stale.results[0]?.status === "changed", out.stale.results)
  ctx.check("stale-path-failed", out.stale.results[0]?.status === "failed" && /postcondition/.test(out.stale.results[0]?.summary ?? ""), out.stale.results)
  ctx.check("signed-in", out.auth.status === "satisfied", out.auth)
  ctx.check("auth-names-provider-recovery", out.auth.status === "needs-auth" && out.auth.provider === "bedrock" && /AWS credentials/.test(out.auth.recovery ?? ""), out.auth)
  ctx.check("credential-untouched", out.credentialKept === true, null)
  ctx.expectFail(["collision-installed-beside", "stale-path-counted-installed", "signed-in"])
}

// Tier G: the native route on a clean Windows guest, downloading the real release: the load
// plans one install, the approved load must be seen from a fresh launch at the pin, and a second
// load has nothing to do. See test/fixtures/guest-load.mjs.
export async function live(ctx, target) {
  if (target.variant === "failure") return ctx.inconclusive("the failure variant's planted defects run at tier F")
  const { guestLoad } = await import("../fixtures/guest-load.mjs")
  return guestLoad(ctx, target, { windows: [{ id: "claude-code", version: "2.1.317", command: "claude" }], linux: [{ id: "claude-code", version: "2.1.317", command: "claude" }] })
}

