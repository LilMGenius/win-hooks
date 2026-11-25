// Task 34's creator catalog as a repeatable case. Happy: the shipped catalog passes every check
// with the founder profile first; every registered adapter is reachable through inventory and
// planning; a profile exported from a save full of private data carries only tool ids, pinned
// versions and adapter settings; an inventory with no browser capability selected reads no
// browser history; and with collection disabled no session file is opened. Failure plants a
// removed adapter registration, overstated support, forged authorship, a secret and a path
// traversal into copies of the catalog: each must be caught by its own check.
import path from "node:path"
import { pathToFileURL } from "node:url"
import { ROOT } from "../helpers/harness.mjs"

export const name = "profiles"
export const tier = "F"

const DRIVER = [
  "const [root, work, variant] = process.argv.slice(1)",
  "const u = (p) => new URL(p, root).href",
  "const fs = await import('node:fs'); const path = await import('node:path')",
  "const { createRegistry, defineAdapter } = await import(u('src/adapters.mjs'))",
  "const { builtinRegistry, inspect, loadSupport } = await import(u('src/inventory.mjs'))",
  "const { planTools } = await import(u('src/lifecycle.mjs'))",
  "const { collectRecords } = await import(u('src/collect.mjs'))",
  "const { CATALOG_ROOT, checkCatalog, loadCatalog } = await import(u('src/profiles/catalog.mjs'))",
  "const { exportProfile, scanPublic } = await import(u('src/profiles/export.mjs'))",
  "const registry = await builtinRegistry(); const support = loadSupport()",
  "const codes = (p) => [...new Set(p.map((x) => x.code))].sort()",
  "const copy = (n) => { const r = path.join(work, n, 'profiles'); fs.cpSync(CATALOG_ROOT, r, { recursive: true }); return r }",
  "const edit = (r, fn) => { const f = path.join(r, 'index.json'); const i = JSON.parse(fs.readFileSync(f, 'utf8')); fn(i.profiles[0], r); fs.writeFileSync(f, JSON.stringify(i)) }",
  "const out = {}",
  "if (variant === 'happy') {",
  "  const entries = loadCatalog({ registry, support })",
  "  out.first = { id: entries[0].id, label: entries[0].label, creator: entries[0].creator, leaks: scanPublic(entries[0].profile).length }",
  "  out.unreachable = []",
  "  for (const platform of ['win32', 'linux']) { const ctx = { env: { PATH: work }, platform, arch: 'x64', home: work, addToPath: async () => ({ changed: false }), freshWhich: async () => null }; const inv = await inspect({ registry, select: registry.ids(), ctx }); for (const id of registry.ids()) { const e = await planTools({ registry, profile: { tools: [{ id, version: registry.get(id).defaultVersion ?? '1.0.0' }] }, inventory: inv, ctx }); if (!e.some((x) => x.id === id)) out.unreachable.push(platform + ':' + id) } }",
  "  const manifest = { npmGlobals: ['@openai/codex@0.166.0'], tools: [{ id: 'cli-proxy-api', version: '8.0.29' }], cliProxyApi: { listen: '127.0.0.1:8317' }, env: { KEY: 'sk-' + 'c'.repeat(40) }, capturedFrom: { home: 'D:\\\\Profiles\\\\pat' }, description: 'pat@example.com' }",
  "  const { profile } = exportProfile({ manifest, registry, id: 'sample', creator: 'sample', intendedWorkflow: 'Codex work.' })",
  "  out.exported = { tools: profile.tools.map((t) => t.id), leaks: scanPublic(profile).length, text: JSON.stringify(profile) }",
  "  let browserReads = 0",
  "  const browser = defineAdapter({ id: 'browser-history', capabilities: ['browser-history'], detect: async () => { browserReads++; return { id: 'browser-history', installed: true, executable: null, reachable: null, authenticated: null, inferenceVerified: null, route: null, candidates: [], ambiguities: [] } } })",
  "  const gaps = await inspect({ registry: createRegistry([browser]), gaps: true, ctx: { env: {}, platform: process.platform, home: work } })",
  "  out.browser = { reads: browserReads, skipped: gaps.skipped.map((s) => s.id) }",
  "  let opens = 0",
  "  const io = new Proxy(await import('node:fs/promises'), { get: (t, k) => (...a) => { opens++; return t[k](...a) } })",
  "  const sessions = path.join(work, 'sessions'); fs.mkdirSync(sessions); fs.writeFileSync(path.join(sessions, 'a.jsonl'), '{\"sessionId\":\"x\"}\\n')",
  "  const disabled = await collectRecords({ sources: [{ id: 'codex', roots: [sessions] }], window: { maxAgeDays: 30 }, now: Date.now(), policy: { collection: 'disabled' }, io, env: {} })",
  "  out.collection = { status: disabled.status, opens }",
  "} else {",
  "  out.removed = codes(checkCatalog({ registry: createRegistry(registry.ids().filter((id) => id !== 'codex').map((id) => registry.get(id))), support, root: copy('removed') }))",
  "  const over = copy('over'); edit(over, (e) => { const c = e.compatibility['windows-x64']; c[Object.keys(c).find((k) => c[k] !== 'verified')] = 'verified' }); out.overstated = codes(checkCatalog({ registry, support, root: over }))",
  "  const forged = copy('forged'); edit(forged, (e) => { e.creatorApproved = false }); out.forged = codes(checkCatalog({ registry, support, root: forged }))",
  "  const secret = copy('secret'); const f = path.join(secret, 'lilmgenius-agent-setup', 'profile.json'); const p = JSON.parse(fs.readFileSync(f, 'utf8')); p.settings['win-hooks'].password = 'x'; fs.writeFileSync(f, JSON.stringify(p)); out.secret = codes(checkCatalog({ registry, support, root: secret }))",
  "  const trav = copy('trav'); edit(trav, (e) => { e.path = '../../outside/profile.json' }); out.traversal = codes(checkCatalog({ registry, support, root: trav }))",
  "}",
  "console.log(JSON.stringify(out))",
].join("\n")

async function drive(ctx, variant) {
  const work = ctx.tmp("work")
  const r = await ctx.run(process.execPath, ["--input-type=module", "-e", DRIVER, pathToFileURL(ROOT + path.sep).href, work, variant], { env: ctx.env(), timeoutMs: 300_000 })
  return JSON.parse(r.stdout.toString().trim().split("\n").pop())
}

export async function happy(ctx) {
  const out = await drive(ctx, "happy")
  ctx.check("founder-profile-first-and-clean", out.first.id === "lilmgenius-agent-setup" && out.first.label === "creator" && out.first.creator === "LilMGenius" && out.first.leaks === 0, out.first)
  ctx.check("every-adapter-reachable", out.unreachable.length === 0, out.unreachable)
  ctx.check("export-by-allowlist", out.exported.leaks === 0 && !/127\.0\.0\.1|sk-|example\.com|Profiles/.test(out.exported.text) && JSON.stringify(out.exported.tools) === JSON.stringify(["cli-proxy-api", "codex"]), out.exported)
  ctx.check("no-browser-read-unselected", out.browser.reads === 0 && out.browser.skipped.includes("browser-history"), out.browser)
  ctx.check("disabled-collection-opens-nothing", out.collection.status === "disabled" && out.collection.opens === 0, out.collection)
}

export async function failure(ctx) {
  const out = await drive(ctx, "failure")
  const passes = (c) => c.length === 0
  ctx.check("removed-adapter-accepted", passes(out.removed), out.removed)
  ctx.check("removed-adapter-caught", out.removed.includes("unregistered-adapter"), out.removed)
  ctx.check("overstated-support-accepted", passes(out.overstated), out.overstated)
  ctx.check("overstated-support-caught", out.overstated.includes("overstated-support"), out.overstated)
  ctx.check("forged-authorship-accepted", passes(out.forged), out.forged)
  ctx.check("forged-authorship-caught", out.forged.includes("forged-authorship"), out.forged)
  ctx.check("secret-accepted", passes(out.secret), out.secret)
  ctx.check("secret-caught", out.secret.includes("invalid-profile"), out.secret)
  ctx.check("traversal-accepted", passes(out.traversal), out.traversal)
  ctx.check("traversal-caught", out.traversal.includes("traversal"), out.traversal)
  ctx.expectFail(["removed-adapter-accepted", "overstated-support-accepted", "forged-authorship-accepted", "secret-accepted", "traversal-accepted"])
}

