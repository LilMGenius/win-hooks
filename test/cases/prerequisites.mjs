// Task 19's prerequisites as a repeatable case. A driver process loads a profile naming one tool
// that needs another, through the real lifecycle (preflight, argv steps, executor, fresh-launch
// postcondition) against a logging fake package manager, so nothing on the host changes. Happy: the
// missing prerequisite is planned as its own action the tool waits for, git, node and pwsh stay out
// because nothing needs them, both install, a fresh launch starts each at its pin, the inventory
// then lists them, and a second load has nothing to do. Every eight-operation cell of the git, node
// and pwsh adapters is explicit. Failure plants three defects in turn: the manager denies the
// privilege it needs, the manager is missing, and an existing copy belongs to another installer.
// Each must stop with its own cause, and the last two before the manager is ever started.
import { mkdirSync, writeFileSync } from "node:fs"
import path from "node:path"
import { pathToFileURL } from "node:url"
import { ROOT } from "../helpers/harness.mjs"

export const name = "prerequisites"
export const tier = "F"

const DRIVER = [
  "const [root, work, variant] = process.argv.slice(1)",
  "const u = (p) => new URL(p, root).href",
  "const { createRegistry } = await import(u('src/adapters.mjs'))",
  "const { builtinRegistry, inspect, loadSupport } = await import(u('src/inventory.mjs'))",
  "const { executorAdapter, planTools } = await import(u('src/lifecycle.mjs'))",
  "const { planLoad, applyLoad } = await import(u('src/load.mjs'))",
  "const { openJournal } = await import(u('src/journal.mjs'))",
  "const { fakeAdapter, fakeCommand, world } = await import(u('test/fixtures/fake-manager.mjs'))",
  "const fs = await import('node:fs'); const path = await import('node:path')",
  "const real = await builtinRegistry()",
  "const profile = { files: [], dirs: [], tools: [{ id: 'needy', version: '2.0.0' }] }",
  "const out = {}",
  "async function load(w, registry, env = w.ctx.env, prof = profile) {",
  "  const ctx = { ...w.ctx, env }",
  "  const entries = await planTools({ registry, profile: prof, inventory: null, ctx })",
  "  const planned = planLoad({ dataRoot: w.root, profile: prof, home: w.root, toolPlan: entries, support: loadSupport() })",
  "  const adapters = Object.fromEntries(registry.ids().filter((id) => registry.get(id).lifecycle).map((id) => [id, executorAdapter(registry.get(id), ctx)]))",
  "  const stateRoot = path.join(w.root, 'state')",
  "  const run = await applyLoad({ planned, approval: planned.digest, stateRoot, journal: openJournal({ stateRoot, home: w.root }), adapters })",
  "  return { plan: planned.plan.actions.map((a) => ({ adapter: a.action.adapterId, op: a.action.operation, deps: a.dependsOn.length, requires: a.requires, blocked: a.blocked ?? null })), results: run.results.map((r) => ({ status: r.status, summary: r.evidence[0]?.summary })), exitCode: run.exitCode }",
  "}",
  "const registryFor = (opts = {}) => createRegistry([fakeAdapter({ ...opts }), fakeAdapter({ id: 'needy', requires: ['faketool'], ...opts }), ...['git', 'node', 'pwsh'].map((id) => real.get(id))])",
  "if (variant === 'happy') {",
  "  const w = world(path.join(work, 'happy'))",
  "  const registry = registryFor()",
  "  out.first = await load(w, registry)",
  "  out.calls = w.calls()",
  "  const fresh = { ...w.ctx.env, PATH: w.fresh + path.delimiter + w.ctx.env.PATH }",
  "  out.inventory = (await inspect({ registry, select: ['faketool', 'needy'], ctx: { ...w.ctx, env: fresh } })).tools.map((t) => ({ id: t.id, installed: t.installed, version: t.route?.version ?? null }))",
  "  out.second = await load(w, registry, fresh)",
  "  const support = loadSupport()",
  "  out.missingCells = []",
  "  for (const id of ['git', 'node', 'pwsh']) for (const os of support.os) for (const arch of support.arch) for (const op of support.operations) if (!support.cells.some((c) => c.adapter === id && [os, '*'].includes(c.os) && [arch, '*'].includes(c.arch) && c.operation === op)) out.missingCells.push([id, os, arch, op].join(' '))",
  "} else {",
  "  const denied = world(path.join(work, 'denied'), { FAKE_DENY: '1' })",
  "  out.denied = await load(denied, registryFor())",
  "  const missing = world(path.join(work, 'missing'))",
  "  fs.rmSync(missing.bin, { recursive: true, force: true })",
  "  out.missing = await load(missing, registryFor())",
  "  out.missingCalls = missing.calls().length",
  "  const foreign = world(path.join(work, 'foreign'))",
  "  const npmBin = path.join(foreign.root, 'node_modules', '.bin')",
  "  fakeCommand(npmBin, 'faketool', 'console.log(\"faketool version 0.9.0\")')",
  "  const before = fs.readFileSync(path.join(npmBin, 'faketool.cjs'), 'utf8')",
  // The pinned tool itself is the copy another installer owns; a present prerequisite at any
  // version satisfies a tool, so only a pinned tool can be the conflict.
  "  out.foreign = await load(foreign, registryFor({ owner: 'vendor-installer' }), { ...foreign.ctx.env, PATH: npmBin + path.delimiter + foreign.ctx.env.PATH }, { files: [], dirs: [], tools: [{ id: 'faketool', version: '1.0.0' }] })",
  "  out.foreignCalls = foreign.calls().length",
  "  out.foreignKept = fs.readFileSync(path.join(npmBin, 'faketool.cjs'), 'utf8') === before",
  "}",
  "console.log(JSON.stringify(out))",
].join("\n")

async function drive(ctx, variant) {
  const work = ctx.tmp("work")
  mkdirSync(work, { recursive: true })
  const root = pathToFileURL(ROOT + path.sep).href
  const r = await ctx.run(process.execPath, ["--input-type=module", "-e", DRIVER, root, work, variant], { env: ctx.env(), timeoutMs: 120_000 })
  return JSON.parse(r.stdout.toString().trim().split("\n").pop())
}

const ok = (run) => run.results.length > 0 && run.results.every((r) => r.status === "changed")

export async function happy(ctx) {
  const out = await drive(ctx, "happy")
  const plan = out.first.plan
  ctx.check("prerequisite-planned-first", plan.length === 2 && plan[0].adapter === "faketool" && plan[0].deps === 0 && plan[1].adapter === "needy" && plan[1].deps === 1, plan)
  ctx.check("unneeded-prerequisites-absent", !plan.some((a) => ["git", "node", "pwsh"].includes(a.adapter)), plan)
  ctx.check("both-installed-and-launch-verified", ok(out.first) && out.first.results.every((r) => /starts from a fresh launch/.test(r.summary)), out.first.results)
  ctx.check("manager-argv-pinned", JSON.stringify(out.calls) === JSON.stringify([["install", "faketool", "--version", "1.0.0"], ["install", "needy", "--version", "2.0.0"]]), out.calls)
  ctx.check("inventory-lists-selected-tools", JSON.stringify(out.inventory) === JSON.stringify([{ id: "faketool", installed: true, version: "1.0.0" }, { id: "needy", installed: true, version: "2.0.0" }]), out.inventory)
  ctx.check("second-load-noop", out.second.plan.length === 0, out.second.plan)
  ctx.check("every-cell-explicit", out.missingCells.length === 0, out.missingCells.slice(0, 10))
}

export async function failure(ctx) {
  const out = await drive(ctx, "failure")
  ctx.check("denied-install-changed", ok(out.denied), out.denied.results)
  ctx.check("denied-reported-as-privilege", /privilege-denied/.test(out.denied.results[0]?.summary ?? "") && out.denied.results[1]?.status === "failed" && out.denied.exitCode !== 0, out.denied.results)
  ctx.check("missing-manager-installed", ok(out.missing), out.missing.results)
  ctx.check("missing-manager-explained-before-run", out.missing.plan.every((a) => a.requires === "blocked" && a.blocked?.code === "missing-manager") && out.missingCalls === 0, { plan: out.missing.plan, calls: out.missingCalls })
  ctx.check("foreign-install-changed", ok(out.foreign), out.foreign.results)
  ctx.check("foreign-install-left-alone", out.foreign.results[0]?.status === "conflict" && out.foreignCalls === 0 && out.foreignKept, { results: out.foreign.results, calls: out.foreignCalls })
  ctx.expectFail(["denied-install-changed", "missing-manager-installed", "foreign-install-changed"])
}


// Tier G: git through winget on Windows, Node 24 through the nodejs.org tarball on Linux, each a
// prerequisite the clean guest lacks; see test/fixtures/guest-load.mjs.
export async function live(ctx, target) {
  if (target.variant === "failure") return ctx.inconclusive("the failure variant's planted defects run at tier F; tier G proves the selected route")
  const { guestLoad } = await import("../fixtures/guest-load.mjs")
  return guestLoad(ctx, target, { windows: [{ id: "git", version: "2.47.1", command: "git" }], linux: [{ id: "node", version: "24.22.1", command: "node" }] })
}
