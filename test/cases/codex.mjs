// Task 23's Codex lifecycle as a repeatable case, offline against a stand-in codex and npm
// (test/fixtures/fake-codex.mjs). Happy: a load plans codex after node, npm installs the exact pin,
// its global bin goes on PATH, a fresh launch starts codex at the pin, config.toml's provider route
// is unchanged, sign-in and the sandbox are observed separately, and inference stays unclaimed.
// Failure plants a sandbox that refuses to start commands, a standalone copy already on PATH (the
// wrong route for agenv to touch), and an install that rewrites config.toml: the refusal must be
// a sandbox denial and never a model failure, the standalone copy must be left alone, and the
// install that moved the provider route must fail.
import path from "node:path"
import { pathToFileURL } from "node:url"
import { ROOT } from "../helpers/harness.mjs"

export const name = "codex"
export const tier = "F"

const DRIVER = [
  "const [root, work, variant] = process.argv.slice(1)",
  "const u = (p) => new URL(p, root).href",
  "const fs = await import('node:fs'); const path = await import('node:path')",
  "const { createRegistry } = await import(u('src/adapters.mjs'))",
  "const { builtinRegistry, loadSupport } = await import(u('src/inventory.mjs'))",
  "const { applyOperation, planTools, preflight } = await import(u('src/lifecycle.mjs'))",
  "const { planLoad } = await import(u('src/load.mjs'))",
  "const { authStatus, providerRoute, sandboxReadiness } = await import(u('adapters/codex/adapter.mjs'))",
  "const { CODEX, command, machine } = await import(u('test/fixtures/fake-codex.mjs'))",
  "const registry = await builtinRegistry(); const cx = registry.get('codex')",
  "const home = (n) => { const d = path.join(work, n); fs.mkdirSync(d, { recursive: true }); return d }",
  "const out = {}",
  "const config = 'model_provider = \"proxy\"\\n[model_providers.proxy]\\nbase_url = \"http://127.0.0.1:8317/v1\"\\n'",
  "if (variant === 'happy') {",
  "  const m = machine(home('happy'), { FAKE_LOGGED_IN: '0' })",
  "  fs.writeFileSync(path.join(m.home, '.codex', 'config.toml'), config)",
  "  const mgrDir = home('winget'); fs.writeFileSync(path.join(mgrDir, 'winget.exe'), '')",
  "  const entries = await planTools({ registry: createRegistry(['codex', 'node'].map((id) => registry.get(id))), profile: { tools: [{ id: 'codex', version: '0.166.0' }] }, inventory: null, ctx: { ...m.ctx, platform: 'win32', env: { PATH: mgrDir, PATHEXT: '.EXE' } } })",
  "  out.plan = entries.map((e) => [e.id, e.operation, e.after, e.preflight?.status])",
  "  out.install = await applyOperation(cx, 'install', m.ctx, { version: '0.166.0' }, { observation: { installed: false } })",
  "  out.added = m.added.length === 1 && m.added[0] === m.bin",
  "  out.provider = providerRoute(m.ctx)",
  "  const exe = (await m.ctx.freshLaunch('codex')).selected",
  "  out.auth = await authStatus(m.ctx, exe)",
  "  out.sandbox = await sandboxReadiness(m.ctx, exe)",
  "  const seen = await cx.detect({ ...m.ctx, env: { ...m.env, PATH: m.bin + path.delimiter + m.env.PATH } })",
  "  out.inference = seen.inferenceVerified",
  "} else {",
  "  const denied = machine(home('denied'), { FAKE_SANDBOX: 'deny' })",
  "  out.sandbox = await sandboxReadiness(denied.ctx, command(path.join(denied.home, 'bin'), 'codex', CODEX))",
  "  const st = machine(home('standalone'))",
  "  const sdir = path.join(st.home, '.codex', 'packages', 'standalone', 'current'); command(sdir, 'codex', CODEX)",
  "  const stCtx = { ...st.ctx, env: { ...st.env, PATH: sdir + path.delimiter + st.env.PATH } }",
  "  const seen = await cx.detect(stCtx)",
  "  const pf = await preflight(cx, 'update', stCtx, { version: '0.167.0' }, seen)",
  "  out.standalone = { status: pf.blocked?.status ?? 'planned', code: pf.blocked?.code ?? null, npmCalls: fs.existsSync(st.env.FAKE_LOG) }",
  "  const moved = machine(home('moved'))",
  "  const cfg = path.join(moved.home, '.codex', 'config.toml'); fs.writeFileSync(cfg, config)",
  "  moved.env.FAKE_TOUCH_CONFIG = cfg",
  "  out.moved = await applyOperation(cx, 'install', moved.ctx, { version: '0.166.0' }, { observation: { installed: false } })",
  "}",
  "console.log(JSON.stringify(out))",
].join("\n")

async function drive(ctx, variant) {
  const work = ctx.tmp("work")
  const r = await ctx.run(process.execPath, ["--input-type=module", "-e", DRIVER, pathToFileURL(ROOT + path.sep).href, work, variant], { env: ctx.env(), timeoutMs: 120_000 })
  return JSON.parse(r.stdout.toString().trim().split("\n").pop())
}

export async function happy(ctx) {
  const out = await drive(ctx, "happy")
  ctx.check("node-planned-before-codex", JSON.stringify(out.plan) === JSON.stringify([["codex", "install", ["node"], "planned"], ["node", "install", [], "planned"]]), out.plan)
  ctx.check("npm-install-launch-verified", out.install.status === "changed" && /codex 0\.166\.0 starts from a fresh launch|verified/.test(out.install.summary) && out.added, out.install)
  ctx.check("provider-route-kept", out.provider.provider === "proxy" && out.provider.baseUrl === "http://127.0.0.1:8317/v1", out.provider)
  // The config routes Codex through the proxy provider, so the recovery step is that provider's.
  ctx.check("auth-observed-separately", out.auth.status === "needs-auth" && out.auth.provider === "proxy" && /proxy provider/.test(out.auth.recovery ?? ""), out.auth)
  ctx.check("sandbox-observed-separately", out.sandbox.status === "ready", out.sandbox)
  ctx.check("inference-not-claimed", out.inference === null, out.inference)
}

export async function failure(ctx) {
  const out = await drive(ctx, "failure")
  ctx.check("sandbox-ready", out.sandbox.status === "ready", out.sandbox)
  ctx.check("denial-is-sandbox-not-model", out.sandbox.status === "sandbox-denied" && /not a model or network failure/.test(out.sandbox.reason ?? ""), out.sandbox)
  ctx.check("standalone-updated-by-agenv", out.standalone.status === "planned", out.standalone)
  ctx.check("standalone-left-to-its-route", out.standalone.status === "conflict" && out.standalone.code === "foreign-install" && !out.standalone.npmCalls, out.standalone)
  ctx.check("moved-provider-accepted", out.moved.status === "changed", out.moved)
  ctx.check("moved-provider-fails", out.moved.status === "failed" && /provider route was not preserved/.test(out.moved.summary ?? ""), out.moved)
  ctx.expectFail(["sandbox-ready", "standalone-updated-by-agenv", "moved-provider-accepted"])
}

// Tier G: a clean Windows guest with neither Node nor Codex. The load plans node (winget) and
// codex (npm at the exact pin) in that order; codex must then start from a fresh launch at the pin
// and a second load must have nothing to do. No sign-in and no paid request happen.
export async function live(ctx, target) {
  if (target.variant === "failure") return ctx.inconclusive("the failure variant's planted defects run at tier F")
  const { guestLoad } = await import("../fixtures/guest-load.mjs")
  return guestLoad(ctx, target, { windows: [{ id: "node", version: "24.22.1", command: "node" }, { id: "codex", version: "0.166.0", command: "codex" }] })
}

