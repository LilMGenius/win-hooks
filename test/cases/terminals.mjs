// Task 21's terminal and session tools as a repeatable case. Happy: each platform's role
// suggestions come from the catalog, and a supported choice (tmux on Linux and macOS, Ghostty on
// macOS) is planned as an install of that tool and nothing else. Failure chooses tools agenv cannot
// install on this platform (Ghostty on Windows and Linux, tmux on Windows) and asks for the session
// role on a Windows machine without WSL: each choice must be blocked with its reason before
// anything runs, no other product may appear in its place, and turning WSL on must be named as the
// person's step.
import path from "node:path"
import { pathToFileURL } from "node:url"
import { ROOT } from "../helpers/harness.mjs"

export const name = "terminals"
export const tier = "F"

const DRIVER = [
  "const [root, work, variant] = process.argv.slice(1)",
  "const u = (p) => new URL(p, root).href",
  "const { builtinRegistry, loadSupport } = await import(u('src/inventory.mjs'))",
  "const { planTools } = await import(u('src/lifecycle.mjs'))",
  "const { planLoad } = await import(u('src/load.mjs'))",
  "const { recommend } = await import(u('src/recommend.mjs'))",
  "const registry = await builtinRegistry()",
  // A machine with nothing installed and no managers on PATH; preflight blockers other than the
  // platform's own (a missing manager) are filtered out of what the case compares.
  "const ctx = (platform, extra = {}) => ({ env: { PATH: work }, platform, arch: 'x64', home: work, ghosttyApps: [], wsl: { present: false, distributions: [] }, ...extra })",
  "const planFor = async (platform, tools) => { const profile = { files: [], dirs: [], tools }; const c = ctx(platform); const entries = await planTools({ registry, profile, inventory: null, ctx: c }); return planLoad({ dataRoot: work, profile, home: work, platform, toolPlan: entries, support: loadSupport() }).plan.actions.map((a) => ({ adapter: a.action.adapterId, op: a.action.operation, blocked: a.blocked?.status ?? null, code: a.blocked?.code ?? null, reason: a.blocked?.reason ?? null })) }",
  "const out = {}",
  "if (variant === 'happy') {",
  "  out.roles = {}",
  "  for (const p of ['darwin', 'linux', 'win32']) out.roles[p] = (await recommend({ roles: ['terminal', 'session'], registry, ctx: ctx(p, { wsl: { present: true, distributions: ['Ubuntu'] } }) })).map((r) => r.recommend)",
  "  out.mac = await planFor('darwin', [{ id: 'ghostty', version: '1.2.3' }, { id: 'tmux', version: '3.5' }])",
  "  out.linux = await planFor('linux', [{ id: 'tmux', version: '3.4' }])",
  "} else {",
  "  out.win = await planFor('win32', [{ id: 'ghostty', version: '1.2.3' }, { id: 'tmux', version: '3.4' }])",
  "  out.linux = await planFor('linux', [{ id: 'ghostty', version: '1.2.3' }])",
  "  out.session = (await recommend({ roles: ['session'], registry, ctx: ctx('win32') }))[0]",
  "}",
  "console.log(JSON.stringify(out))",
].join("\n")

async function drive(ctx, variant) {
  const work = ctx.tmp("work")
  const r = await ctx.run(process.execPath, ["--input-type=module", "-e", DRIVER, pathToFileURL(ROOT + path.sep).href, work, variant], { env: ctx.env(), timeoutMs: 60_000 })
  return JSON.parse(r.stdout.toString().trim().split("\n").pop())
}

// Plan order follows action ids, so the comparison is by set.
const ids = (plan) => plan.map((a) => a.adapter + ":" + a.op).sort()
const platformBlock = (a) => a.blocked === "unsupported" && a.code === "unsupported"

export async function happy(ctx) {
  const out = await drive(ctx, "happy")
  ctx.check("roles-from-catalog", JSON.stringify(out.roles) === JSON.stringify({ darwin: ["ghostty", "tmux"], linux: [null, "tmux"], win32: [null, null] }), out.roles)
  ctx.check("mac-plans-the-chosen-tools-only", JSON.stringify(ids(out.mac)) === JSON.stringify(["ghostty:install", "tmux:install"]) && !out.mac.some(platformBlock), out.mac)
  ctx.check("linux-plans-tmux-only", JSON.stringify(ids(out.linux)) === JSON.stringify(["tmux:install"]) && !out.linux.some(platformBlock), out.linux)
}

export async function failure(ctx) {
  const out = await drive(ctx, "failure")
  ctx.check("unsupported-choices-planned-to-run", [...out.win, ...out.linux].some((a) => !a.blocked), { win: out.win, linux: out.linux })
  ctx.check("each-choice-blocked-with-its-reason", [...out.win, ...out.linux].every((a) => platformBlock(a) && a.reason.length > 20) && /no Windows build/.test(out.win.find((a) => a.adapter === "ghostty")?.reason ?? "") && /WSL/.test(out.win.find((a) => a.adapter === "tmux")?.reason ?? "") && /no Linux build/.test(out.linux[0]?.reason ?? ""), { win: out.win, linux: out.linux })
  ctx.check("nothing-substituted", JSON.stringify(ids(out.win)) === JSON.stringify(["ghostty:install", "tmux:install"]) && JSON.stringify(ids(out.linux)) === JSON.stringify(["ghostty:install"]), { win: ids(out.win), linux: ids(out.linux) })
  ctx.check("wsl-step-named", out.session?.via === "wsl" && /wsl --install/.test(out.session?.next ?? ""), out.session)
  ctx.check("wsl-present", out.session?.wsl?.present === true, out.session?.wsl)
  ctx.expectFail(["unsupported-choices-planned-to-run", "wsl-present"])
}

// Tier G: tmux through apt on a clean Ubuntu guest. The base image ships tmux, so the case first
// removes it; the load must then plan exactly that install, a login shell must start tmux 3.4
// afterwards, and a second load must find nothing to do. See test/fixtures/guest-load.mjs.
export async function live(ctx, target) {
  if (target.variant === "failure") return ctx.inconclusive("the failure variant's planted choices run at tier F")
  const { guestLoad } = await import("../fixtures/guest-load.mjs")
  return guestLoad(ctx, target, { linux: [{ id: "tmux", version: "3.4", command: "tmux" }] }, { linux: [["/usr/bin/sudo", "-n", "/usr/bin/apt-get", "remove", "-y", "tmux"]] })
}

