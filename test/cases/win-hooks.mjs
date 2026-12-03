// Task 24's win-hooks adapter as a repeatable case, offline against a stand-in npm, win-hooks CLI
// and host CLIs (test/fixtures/fake-win-hooks.mjs). Happy: a profile without win-hooks plans no
// win-hooks action; selecting it installs the pinned release through npm (on Windows) and a fresh
// launch starts it, activation registers the plugin with the one host named, and repair calls
// win-hooks patch until status reports every host healthy. Failure asks for it on Linux and
// macOS, declines activation by naming no host, and plants a repair that does not heal: each must
// be refused or reported, and nothing may be registered.
import path from "node:path"
import { pathToFileURL } from "node:url"
import { ROOT } from "../helpers/harness.mjs"

export const name = "win-hooks"
export const tier = "F"

const DRIVER = [
  "const [root, work, variant] = process.argv.slice(1)",
  "const u = (p) => new URL(p, root).href",
  "const fs = await import('node:fs'); const path = await import('node:path')",
  "const { createRegistry } = await import(u('src/adapters.mjs'))",
  "const { builtinRegistry } = await import(u('src/inventory.mjs'))",
  "const { applyOperation, planTools, preflight } = await import(u('src/lifecycle.mjs'))",
  "const { machine } = await import(u('test/fixtures/fake-win-hooks.mjs'))",
  "const real = await builtinRegistry(); const wh = real.get('win-hooks')",
  "const registry = createRegistry(['win-hooks', 'node', 'git'].map((id) => real.get(id)))",
  "const home = (n) => { const d = path.join(work, n); fs.mkdirSync(d, { recursive: true }); return d }",
  "const win = process.platform === 'win32'",
  "const out = { win }",
  "if (variant === 'happy') {",
  "  const m = machine(home('happy'))",
  "  out.defaultPlan = (await planTools({ registry, profile: { tools: [{ id: 'git', version: '2.47.1' }] }, inventory: null, ctx: { ...m.ctx, platform: 'win32' } })).map((e) => e.id)",
  "  if (win) {",
  "    out.install = await applyOperation(wh, 'install', m.ctx, { version: '1.14.0' }, { observation: { installed: false } })",
  "    out.activate = await applyOperation(wh, 'configure', m.ctx, { version: '1.14.0', hosts: ['codex'] }, { observation: { installed: true } })",
  "    fs.writeFileSync(m.env.FAKE_HOOKS_STATE, 'broken')",
  "    out.repair = await applyOperation(wh, 'repair', m.onPath(), {}, { observation: { installed: true } })",
  "    out.calls = m.calls().map((c) => c.join(' '))",
  "  }",
  "} else {",
  "  const m = machine(home('failure'))",
  "  out.elsewhere = []",
  "  for (const platform of ['linux', 'darwin']) out.elsewhere.push((await preflight(wh, 'install', { ...m.ctx, platform }, { version: '1.14.0' }, { installed: false })).blocked?.status ?? 'planned')",
  "  out.declined = (await applyOperation(wh, 'configure', { ...m.ctx, platform: 'win32' }, { version: '1.14.0' }, { observation: { installed: true } })).status",
  "  if (win) {",
  "    const stuck = machine(home('stuck'), { FAKE_PATCH_FAILS: '1' })",
  "    await applyOperation(wh, 'install', stuck.ctx, { version: '1.14.0' }, { observation: { installed: false } })",
  "    fs.writeFileSync(stuck.env.FAKE_HOOKS_STATE, 'broken')",
  "    out.repair = await applyOperation(wh, 'repair', stuck.onPath(), {}, { observation: { installed: true } })",
  "  }",
  "  out.registered = m.calls().filter((c) => c[0] === 'claude' || c[0] === 'codex').length",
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
  ctx.check("default-profile-plans-no-win-hooks", !out.defaultPlan.includes("win-hooks"), out.defaultPlan)
  if (!out.win) return ctx.notRun("windows-lifecycle", "win-hooks installs on Windows only; this runner checks the explicit cells and the default profile")
  ctx.check("pinned-install-launch-verified", out.install.status === "changed" && /win-hooks 1\.14\.0 is found by a fresh launch/.test(out.install.summary), out.install)
  ctx.check("activation-names-one-host", out.activate.status === "changed" && JSON.stringify(out.calls.filter((c) => /^(claude|codex) /.test(c))) === JSON.stringify(["codex plugin marketplace add LilMGenius/show-me-the-env", "codex plugin add show-me-the-env@show-me-the-env"]), out.calls)
  ctx.check("repair-through-the-cli", out.repair.status === "changed" && out.calls.includes("win-hooks patch claude codex"), out.repair)
}

export async function failure(ctx) {
  const out = await drive(ctx, "failure")
  ctx.check("installed-off-windows", out.elsewhere.some((s) => s === "planned"), out.elsewhere)
  ctx.check("non-windows-refused", out.elsewhere.every((s) => s === "unsupported"), out.elsewhere)
  ctx.check("declined-activation-registers-nothing", out.declined === "satisfied" && out.registered === 0, { declined: out.declined, registered: out.registered })
  if (out.win) {
    ctx.check("unhealed-repair-succeeds", out.repair.status === "changed", out.repair)
    ctx.check("unhealed-repair-reported", out.repair.status === "failed", out.repair)
  }
  ctx.expectFail(out.win ? ["installed-off-windows", "unhealed-repair-succeeds"] : ["installed-off-windows"])
}

// Tier G: Node through winget, then win-hooks 1.17.0 through npm on a clean Windows guest; a fresh
// launch must start the pinned release and a second load must have nothing to do. No host plugin
// is registered, since the profile names no host. See test/fixtures/guest-load.mjs.
export async function live(ctx, target) {
  if (target.variant === "failure") return ctx.inconclusive("the failure variant's planted defects run at tier F")
  const { guestLoad } = await import("../fixtures/guest-load.mjs")
  return guestLoad(ctx, target, { windows: [{ id: "node", version: "24.22.1", command: "node" }, { id: "win-hooks", version: "1.17.0", command: "win-hooks" }] })
}

