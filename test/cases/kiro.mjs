// Task 45 adapter kiro: the app read from its own package.json in a planted install root, the MCP
// settings captured by digest, an exact winget install planned on Windows and the person's download
// elsewhere. Failure plants an install whose package.json cannot be read.
import { mkdirSync, writeFileSync } from "node:fs"
import path from "node:path"
import { checkSettings, mod, plantFiles } from "../adapters/settings-case.mjs"

export const name = "kiro"
export const tier = "F"

async function run(ctx, { corrupt }) {
  const A = await mod("adapters/kiro/adapter.mjs")
  const L = await mod("src/lifecycle.mjs")
  const a = A.adapters[0]
  const extra = plantFiles(ctx, A.FILES, ctx.home)
  const root = ctx.tmp("Kiro")
  mkdirSync(path.join(root, "resources", "app"), { recursive: true })
  writeFileSync(path.join(root, "resources", "app", "package.json"), corrupt ? "{not json" : JSON.stringify({ name: "kiro", version: "1.4.86" }))
  const c = { platform: process.platform, home: ctx.home, env: { ...ctx.env(), ...extra }, kiroRoots: [root] }
  const d = await a.detect(c)
  ctx.check("app-version-read", d.installed === true && d.route?.version === "1.4.86", { route: d.route, ambiguities: d.ambiguities })
  if (corrupt) ctx.check("unreadable-named", d.ambiguities.some((x) => x.kind === "unreadable"), d.ambiguities)
  checkSettings(ctx, d, A.FILES)
  const w = L.planOperation(a, "install", { platform: "win32", home: ctx.home }, { version: "1.4.86" })
  ctx.check("winget-pinned", w.status === "planned" && w.steps[0].run.slice(0, 4).join(" ") === "winget install --id Amazon.Kiro" && w.steps[0].run.includes("1.4.86"), w)
  ctx.check("download-is-persons-step-elsewhere", L.planOperation(a, "install", { platform: "darwin", home: ctx.home }).status === "needs-consent", null)
  await ctx.run(process.execPath, ["-e", "process.exit(0)"])
}

export async function happy(ctx) { await run(ctx, { corrupt: false }) }
export async function failure(ctx) {
  await run(ctx, { corrupt: true })
  ctx.expectFail(["app-version-read"])
}


export async function live(ctx, target) {
  const { liveCase } = await import("../adapters/settings-case.mjs")
  await liveCase(ctx, target, "kiro", { version: "1.4.86", needNode: false, installs: true })
}
