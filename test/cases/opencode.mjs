// Task 45 adapter opencode: settings and secrets captured from a disposable home, an exact npm install
// planned with node as the prerequisite that brings npm, and an existing copy no manager owns refused.
import { chmodSync, mkdirSync, writeFileSync, copyFileSync } from "node:fs"
import path from "node:path"
import { checkSettings, mod, plantFiles } from "../adapters/settings-case.mjs"

export const name = "opencode"
export const tier = "F"
const win = process.platform === "win32"

async function run(ctx, { foreign }) {
  const A = await mod("adapters/opencode/adapter.mjs")
  const L = await mod("src/lifecycle.mjs")
  const a = A.adapters[0]
  const home = ctx.home
  const extraEnv = plantFiles(ctx, A.FILES, home)
  const bin = ctx.tmp(foreign ? "loose" : "npm")
  const dir = foreign ? bin : path.join(bin, "npm")
  mkdirSync(dir, { recursive: true })
  // A command at the given version: node itself copied under the command's name answers --version.
  if (win) {
    mkdirSync(path.join(dir, "node_modules", "opencode-ai", "bin"), { recursive: true })
    copyFileSync(process.execPath, path.join(dir, "node_modules", "opencode-ai", "bin", "opencode.exe"))
    writeFileSync(path.join(dir, "opencode.cmd"), '@ECHO off\r\n"%dp0%\\node_modules\\opencode-ai\\bin\\opencode.exe"   %*\r\n')
  } else {
    writeFileSync(path.join(dir, "opencode"), "#!" + process.execPath + "\nconsole.log(process.version)\n"); chmodSync(path.join(dir, "opencode"), 0o755)
  }
  const sys = win ? [process.env.SystemRoot + "\\System32"] : ["/usr/bin", "/bin"]
  const env = { ...ctx.env(), ...extraEnv, PATH: [dir, ...sys].join(path.delimiter), PATHEXT: ".COM;.EXE;.BAT;.CMD" }
  delete env.Path
  const c = { platform: process.platform, arch: process.arch, home, env, freshWhich: async () => null }
  const d = await a.detect(c)
  ctx.check("detected", d.installed === true, { installed: d.installed, route: d.route, ambiguities: d.ambiguities })
  checkSettings(ctx, d, A.FILES)
  const plan = L.planOperation(a, "install", c, { version: "1.19.5" })
  ctx.check("install-pinned-through-npm", plan.status === "planned" && plan.steps[0].run.join(" ") === "npm install -g opencode-ai@1.19.5" && plan.requires.includes("node") && plan.route.managerFrom === "node", plan)
  const pf = await L.preflight(a, "install", c, { version: "1.19.5" }, d)
  ctx.check("install-not-blocked", pf.status === "planned", pf.blocked ?? null)
  if (foreign) ctx.check("foreign-copy-named", pf.blocked?.code === "foreign-install", pf.blocked)
  ctx.check("auth-is-persons-step", (await L.applyOperation(a, "auth", c)).status === "needs-auth", null)
  await ctx.run(process.execPath, ["-e", "process.exit(0)"])
}

export async function happy(ctx) { await run(ctx, { foreign: false }) }
export async function failure(ctx) {
  await run(ctx, { foreign: true })
  ctx.expectFail(["install-not-blocked"])
}


export async function live(ctx, target) {
  const { liveCase } = await import("../adapters/settings-case.mjs")
  await liveCase(ctx, target, "opencode", { version: "1.19.5", needNode: true, installs: true })
}
