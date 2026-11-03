// Task 45 adapter windows-terminal: read from its MSIX record, never from the wt.exe alias; settings
// captured by digest; an exact winget install planned; nothing on other OSes. Failure plants the wt.exe
// alias with no MSIX record, which must not read as installed.
import { writeFileSync } from "node:fs"
import path from "node:path"
import { checkSettings, mod, plantFiles } from "../adapters/settings-case.mjs"

export const name = "windows-terminal"
export const tier = "F"

async function run(ctx, { aliasOnly }) {
  const A = await mod("adapters/windows-terminal/adapter.mjs")
  const L = await mod("src/lifecycle.mjs")
  const a = A.adapters[0]
  const extra = plantFiles(ctx, A.FILES, ctx.home)
  const bin = ctx.tmp("WindowsApps")
  writeFileSync(path.join(bin, "wt.exe"), "")
  const record = aliasOnly ? null : { Version: "1.25.2733.0", InstallLocation: "C:\\Program Files\\WindowsApps\\Microsoft.WindowsTerminal_1.25.2733.0_x64__8wekyb3d8bbwe" }
  const c = { platform: "win32", home: ctx.home, env: { ...ctx.env(), ...extra, PATH: bin }, msixRecord: async () => record }
  const d = await a.detect(c)
  ctx.check("installed-from-msix-record", d.installed === true && d.route?.version === "1.25.2733.0", d.route)
  ctx.check("alias-alone-not-installed", !aliasOnly || d.installed === false, null)
  checkSettings(ctx, { ...d, settings: d.settings.filter((s) => s.repo) }, A.FILES.filter((f) => f.repo))
  const w = L.planOperation(a, "install", { platform: "win32", home: ctx.home }, { version: "1.25.2733.0" })
  ctx.check("winget-pinned", w.status === "planned" && w.steps[0].run.includes("Microsoft.WindowsTerminal") && w.steps[0].run.includes("1.25.2733.0"), w)
  ctx.check("windows-only", L.planOperation(a, "install", { platform: "linux", home: ctx.home }).status === "unsupported", null)
  await ctx.run(process.execPath, ["-e", "process.exit(0)"])
}

export async function happy(ctx) { await run(ctx, { aliasOnly: false }) }
export async function failure(ctx) {
  await run(ctx, { aliasOnly: true })
  ctx.expectFail(["installed-from-msix-record"])
}


export async function live(ctx, target) {
  const { liveCase } = await import("../adapters/settings-case.mjs")
  await liveCase(ctx, target, "windows-terminal", { version: "1.25.2733.0", needNode: false, installs: true })
}
