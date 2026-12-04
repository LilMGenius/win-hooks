// Task 24's win-hooks adapter as a repeatable case, offline against a stand-in win-hooks CLI laid
// out as agenv ships it and stand-in host CLIs (test/fixtures/fake-win-hooks.mjs). Happy: a profile
// without win-hooks plans no win-hooks action; one that selects the release agenv carries plans
// nothing either, since the CLI ships inside agenv, and detection reads that CLI; activation
// registers the plugin with the one host named, and repair runs the CLI's patch until status
// reports every host healthy. Failure asks for it on Linux and macOS, pins a release agenv does not
// carry, declines activation by naming no host, and plants a repair that does not heal: each must
// be refused or reported, nothing may be fetched, and nothing may be registered.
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
  "const { machine, VERSION } = await import(u('test/fixtures/fake-win-hooks.mjs'))",
  "const real = await builtinRegistry(); const wh = real.get('win-hooks')",
  "const registry = createRegistry(['win-hooks', 'node', 'git'].map((id) => real.get(id)))",
  "const home = (n) => { const d = path.join(work, n); fs.mkdirSync(d, { recursive: true }); return d }",
  "const win = process.platform === 'win32'",
  "const out = { win, version: VERSION }",
  "if (variant === 'happy') {",
  "  const m = machine(home('happy'))",
  "  const onWindows = { ...m.ctx, platform: 'win32' }",
  "  out.defaultPlan = (await planTools({ registry, profile: { tools: [{ id: 'git', version: '2.47.1' }] }, inventory: null, ctx: onWindows })).map((e) => e.id)",
  "  out.carriedPlan = (await planTools({ registry, profile: { tools: [{ id: 'win-hooks', version: VERSION }] }, inventory: null, ctx: onWindows })).map((e) => e.id + ':' + e.operation)",
  "  const seen = await wh.detect(onWindows)",
  "  out.detected = { installed: seen.installed, executable: seen.executable, manager: seen.route?.manager ?? null, version: seen.route?.version ?? null }",
  "  if (win) {",
  "    out.activate = await applyOperation(wh, 'configure', m.ctx, { version: VERSION, hosts: ['codex'] }, { observation: { installed: true } })",
  "    fs.writeFileSync(m.env.FAKE_HOOKS_STATE, 'broken')",
  "    out.repair = await applyOperation(wh, 'repair', m.ctx, {}, { observation: { installed: true } })",
  "    out.calls = m.calls().map((c) => c.join(' '))",
  "  }",
  "} else {",
  "  const m = machine(home('failure'))",
  "  out.elsewhere = []",
  "  for (const platform of ['linux', 'darwin']) out.elsewhere.push((await preflight(wh, 'install', { ...m.ctx, platform }, { version: VERSION }, { installed: false })).blocked?.status ?? 'planned')",
  "  out.otherRelease = (await planTools({ registry, profile: { tools: [{ id: 'win-hooks', version: '1.14.0' }] }, inventory: null, ctx: { ...m.ctx, platform: 'win32' } })).map((e) => e.operation + ':' + (e.preflight?.blocked?.code ?? 'planned'))",
  "  out.declined = (await applyOperation(wh, 'configure', { ...m.ctx, platform: 'win32' }, { version: VERSION }, { observation: { installed: true } })).status",
  "  if (win) {",
  "    const stuck = machine(home('stuck'), { FAKE_PATCH_FAILS: '1' })",
  "    fs.writeFileSync(stuck.env.FAKE_HOOKS_STATE, 'broken')",
  "    out.repair = await applyOperation(wh, 'repair', stuck.ctx, {}, { observation: { installed: true } })",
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
  ctx.check("carried-release-plans-nothing", out.carriedPlan.length === 0, out.carriedPlan)
  ctx.check("detects-the-cli-agenv-carries", out.detected.installed === true && out.detected.executable === true && out.detected.manager === "agenv" && out.detected.version === out.version, out.detected)
  if (!out.win) return ctx.notRun("windows-lifecycle", "win-hooks activates and repairs on Windows only; this runner checks the plan, detection and the explicit cells")
  ctx.check("activation-names-one-host", out.activate.status === "changed" && JSON.stringify(out.calls.filter((c) => /^(claude|codex) /.test(c))) === JSON.stringify(["codex plugin marketplace add LilMGenius/show-me-the-env", "codex plugin add show-me-the-env@show-me-the-env"]), out.calls)
  ctx.check("repair-through-the-cli", out.repair.status === "changed" && out.calls.includes("win-hooks patch claude codex"), out.repair)
}

export async function failure(ctx) {
  const out = await drive(ctx, "failure")
  ctx.check("installed-off-windows", out.elsewhere.some((s) => s === "planned"), out.elsewhere)
  ctx.check("non-windows-refused", out.elsewhere.every((s) => s === "unsupported"), out.elsewhere)
  ctx.check("other-release-fetched", out.otherRelease.some((s) => s.endsWith(":planned")), out.otherRelease)
  ctx.check("other-release-reported", JSON.stringify(out.otherRelease) === JSON.stringify(["update:not-applicable"]), out.otherRelease)
  ctx.check("declined-activation-registers-nothing", out.declined === "satisfied" && out.registered === 0, { declined: out.declined, registered: out.registered })
  if (out.win) {
    ctx.check("unhealed-repair-succeeds", out.repair.status === "changed", out.repair)
    ctx.check("unhealed-repair-reported", out.repair.status === "failed", out.repair)
  }
  ctx.expectFail(out.win ? ["installed-off-windows", "other-release-fetched", "unhealed-repair-succeeds"] : ["installed-off-windows", "other-release-fetched"])
}

// Tier G has nothing to run: win-hooks ships inside agenv, so a clean guest has nothing to install
// for it, and what a profile that selects it plans is proven at tier F.
export async function live(ctx) {
  return ctx.inconclusive("win-hooks ships inside agenv, so a clean guest has nothing to install for it; tier F proves its plan, detection and repair")
}

