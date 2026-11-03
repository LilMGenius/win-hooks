// Task 7's inventory as a repeatable case. A driver process runs the shipped inspect() over a
// fixture PATH in a disposable home and reports what it observed; the home's digest is taken
// before and after. Happy has one well-formed tool. Failure adds a second copy of the tool on
// PATH, a tool whose file cannot run and a tool in a location no manager owns: the checks that
// assume one unambiguous, runnable, owned route must fail, and the home must still be untouched.
import { chmodSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from "node:fs"
import { createHash } from "node:crypto"
import path from "node:path"
import { pathToFileURL } from "node:url"
import { ROOT } from "../helpers/harness.mjs"

export const name = "inventory"
export const tier = "F"
const win = process.platform === "win32"

function makeTool(dir, tool, version, broken = false) {
  mkdirSync(path.join(dir, "node_modules", tool), { recursive: true })
  if (!broken) writeFileSync(path.join(dir, "node_modules", tool, "cli.js"), "console.log('" + tool + " " + version + "')\n")
  if (win) return writeFileSync(path.join(dir, tool + ".cmd"), '@ECHO off\r\n"%_prog%"  "%dp0%\\node_modules\\' + tool + '\\cli.js" %*\r\n')
  const f = path.join(dir, tool)
  writeFileSync(f, "#!" + process.execPath + "\nconsole.log('" + tool + " " + version + "')\n")
  chmodSync(f, broken ? 0o000 : 0o755)
}

function digest(root) {
  const h = createHash("sha256")
  const walk = (d) => { for (const e of readdirSync(d, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) { const f = path.join(d, e.name); const s = statSync(f); h.update(f + s.size + s.mtimeMs + s.mode); if (e.isDirectory()) walk(f); else { try { h.update(readFileSync(f)) } catch { h.update("unreadable") } } } }
  walk(root)
  return h.digest("hex")
}

const DRIVER = [
  "const [mod, home, ...dirs] = process.argv.slice(1)",
  "const { inspect } = await import(mod + 'inventory.mjs')",
  "const { commandAdapter, createRegistry } = await import(mod + 'adapters.mjs')",
  "const registry = createRegistry(['tool', 'other', 'broken'].map((id) => commandAdapter({ id, commands: [id] })))",
  "const env = { PATH: dirs.join(process.platform === 'win32' ? ';' : ':'), PATHEXT: '.COM;.EXE;.BAT;.CMD', SystemRoot: process.env.SystemRoot }",
  "const r = await inspect({ registry, select: ['tool', 'other', 'broken'], ctx: { env, platform: process.platform, home } })",
  "console.log(JSON.stringify(r))",
].join("\n")

async function drive(ctx, home, dirs) {
  const mod = pathToFileURL(path.join(ROOT, "src") + path.sep).href
  const r = await ctx.run(process.execPath, ["--input-type=module", "-e", DRIVER, mod, home, ...dirs], { env: ctx.env(), timeoutMs: 60_000 })
  return JSON.parse(r.stdout.toString())
}

function judge(ctx, inv, before, home) {
  const by = Object.fromEntries(inv.tools.map((t) => [t.id, t]))
  ctx.check("home-unchanged", digest(home) === before, null)
  ctx.check("states-kept-apart", inv.tools.every((t) => t.reachable === null && t.authenticated === null && t.inferenceVerified === null), null)
  ctx.check("tool-route-unambiguous", by.tool.installed && by.tool.ambiguities.every((a) => a.kind !== "collision"), by.tool.ambiguities)
  ctx.check("tool-runs", by.tool.executable === true && by.tool.route.version !== null, by.tool.route)
  ctx.check("broken-runs-or-absent", by.broken.installed === false || by.broken.executable === true, { executable: by.broken.executable, ambiguities: by.broken.ambiguities })
  ctx.check("other-manager-known", by.other.installed === false || by.other.route.manager !== null, by.other.route)
}

export async function happy(ctx) {
  const home = ctx.tmp("home")
  const bin = path.join(home, "npm", "node_modules", ".bin")
  mkdirSync(bin, { recursive: true })
  makeTool(bin, "tool", "1.2.3")
  const before = digest(home)
  judge(ctx, await drive(ctx, home, [bin]), before, home)
}

export async function failure(ctx) {
  const home = ctx.tmp("home")
  const first = path.join(home, "npm", "node_modules", ".bin")
  const second = path.join(home, "elsewhere")
  const third = path.join(home, "loose")
  for (const d of [first, second, third]) mkdirSync(d, { recursive: true })
  makeTool(first, "tool", "1.2.3")
  makeTool(second, "tool", "9.9.9")
  makeTool(third, "other", "0.1.0")
  makeTool(third, "broken", "0.0.1", true)
  const before = digest(home)
  judge(ctx, await drive(ctx, home, [first, second, third]), before, home)
  ctx.expectFail(["tool-route-unambiguous", "broken-runs-or-absent", "other-manager-known"])
}
