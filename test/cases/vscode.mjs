// Task 20's VS Code adapters as a repeatable case. The editor application and its code command
// are separate tools: a driver process lays out an installed application with nothing on PATH,
// and the inventory must report the application present and the command absent, a load must plan
// only the command (putting the application's bin folder on PATH), and that action counts only
// once a fresh launch starts code at the editor's version. Failure keeps the PATH change from
// reaching new terminals: the command must be reported as not verified, never as installed.
import path from "node:path"
import { pathToFileURL } from "node:url"
import { ROOT } from "../helpers/harness.mjs"

export const name = "vscode"
export const tier = "F"

const DRIVER = [
  "const [root, work, variant] = process.argv.slice(1)",
  "const u = (p) => new URL(p, root).href",
  "const fs = await import('node:fs'); const path = await import('node:path')",
  "const { builtinRegistry, inspect, loadSupport } = await import(u('src/inventory.mjs'))",
  "const { executorAdapter, planTools } = await import(u('src/lifecycle.mjs'))",
  "const { planLoad, applyLoad } = await import(u('src/load.mjs'))",
  "const { openJournal } = await import(u('src/journal.mjs'))",
  "const { binDir } = await import(u('adapters/vscode/adapter.mjs'))",
  "const app = path.join(work, 'Microsoft VS Code')",
  "fs.mkdirSync(path.join(app, 'resources', 'app'), { recursive: true })",
  "fs.writeFileSync(path.join(app, 'resources', 'app', 'package.json'), JSON.stringify({ version: '1.144.1' }))",
  "const empty = path.join(work, 'empty'); fs.mkdirSync(empty)",
  "const added = []",
  "const base = { env: { PATH: empty, PATHEXT: '.COM;.EXE;.BAT;.CMD' }, platform: process.platform, arch: process.arch, home: work, vscodeRoots: [app], addToPath: async (d) => { added.push(d); return { changed: true } } }",
  "const ctx = { ...base, freshLaunch: async () => variant === 'happy' ? { status: 'satisfied', selected: path.join(binDir(base), 'code'), versionText: '1.144.1\\nabc\\nx64' } : { status: 'failed', reason: 'a fresh launch does not find code' } }",
  "const registry = await builtinRegistry()",
  "const out = {}",
  "out.inventory = (await inspect({ registry, select: ['vscode', 'vscode-cli'], ctx })).tools.map((t) => ({ id: t.id, installed: t.installed, version: t.route?.version ?? null }))",
  "const profile = { files: [], dirs: [], tools: [{ id: 'vscode', version: '1.144.1' }, { id: 'vscode-cli', version: '1.144.1' }] }",
  "const entries = await planTools({ registry, profile, inventory: null, ctx })",
  "const planned = planLoad({ dataRoot: work, profile, home: work, toolPlan: entries, support: loadSupport() })",
  "out.plan = planned.plan.actions.map((a) => a.action.adapterId + ':' + a.action.operation)",
  "const adapters = Object.fromEntries(['vscode', 'vscode-cli'].map((id) => [id, executorAdapter(registry.get(id), ctx)]))",
  "const stateRoot = path.join(work, 'state')",
  "const run = await applyLoad({ planned, approval: planned.digest, stateRoot, journal: openJournal({ stateRoot, home: work }), adapters })",
  "out.results = run.results.map((r) => ({ status: r.status, summary: r.evidence[0]?.summary }))",
  "out.added = added; out.binDir = binDir(base)",
  "console.log(JSON.stringify(out))",
].join("\n")

async function drive(ctx, variant) {
  const work = ctx.tmp("work")
  const r = await ctx.run(process.execPath, ["--input-type=module", "-e", DRIVER, pathToFileURL(ROOT + path.sep).href, work, variant], { env: ctx.env(), timeoutMs: 60_000 })
  return JSON.parse(r.stdout.toString().trim().split("\n").pop())
}

function shared(ctx, out) {
  ctx.check("app-detected-command-absent", JSON.stringify(out.inventory) === JSON.stringify([{ id: "vscode", installed: true, version: "1.144.1" }, { id: "vscode-cli", installed: false, version: null }]), out.inventory)
  ctx.check("only-command-planned", JSON.stringify(out.plan) === JSON.stringify(["vscode-cli:install"]), out.plan)
  ctx.check("bin-folder-put-on-path", JSON.stringify(out.added) === JSON.stringify([out.binDir]), out.added)
}

export async function happy(ctx) {
  const out = await drive(ctx, "happy")
  shared(ctx, out)
  ctx.check("command-verified-by-fresh-launch", out.results[0]?.status === "changed" && /vscode-cli 1\.144\.1 starts from a fresh launch/.test(out.results[0]?.summary ?? ""), out.results)
}

export async function failure(ctx) {
  const out = await drive(ctx, "failure")
  shared(ctx, out)
  ctx.check("command-verified-by-fresh-launch", out.results[0]?.status === "changed", out.results)
  ctx.check("command-not-claimed", out.results[0]?.status === "failed" && /launch-failed/.test(out.results[0]?.summary ?? ""), out.results)
  ctx.expectFail(["command-verified-by-fresh-launch"])
}

// Tier G: winget installs the editor on a clean Windows guest and the code command must then
// start from a fresh launch at the same version; see test/fixtures/guest-load.mjs.
export async function live(ctx, target) {
  if (target.variant === "failure") return ctx.inconclusive("the failure variant's planted defect runs at tier F")
  const { guestLoad } = await import("../fixtures/guest-load.mjs")
  return guestLoad(ctx, target, { windows: [{ id: "vscode", version: "1.143.1", command: "code" }, { id: "vscode-cli", version: "1.143.1", command: "code" }] })
}

