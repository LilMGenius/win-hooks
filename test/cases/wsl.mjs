// Task 45 adapter wsl: wsl --version read from its UTF-16 output, ~/.wslconfig captured by digest,
// and installing, updating or removing WSL left to the person (needs-consent), never run. Failure
// plants the inbox wsl.exe that answers --version with a usage error, which must not read as WSL.
import { checkSettings, mod, plantFiles } from "../adapters/settings-case.mjs"

export const name = "wsl"
export const tier = "F"

async function run(ctx, { inbox }) {
  const A = await mod("adapters/wsl/adapter.mjs")
  const L = await mod("src/lifecycle.mjs")
  const a = A.adapters[0]
  const extra = plantFiles(ctx, A.FILES, ctx.home)
  const text = Buffer.from("WSL version: 2.7.13.0\r\nKernel version: 6.18.33.2-2\r\n", "utf16le").toString("latin1")
  const c = { platform: "win32", home: ctx.home, env: { ...ctx.env(), ...extra }, wslVersion: async () => (inbox ? { exit: 1, stdout: { text: "Usage: wsl.exe [Argument]" } } : { exit: 0, stdout: { text } }) }
  const d = await a.detect(c)
  ctx.check("wsl-detected", d.installed === true && d.route?.version === "2.7.13.0", d.route)
  checkSettings(ctx, d, A.FILES)
  for (const op of ["install", "update", "uninstall"]) ctx.check(op + "-is-persons-step", (await L.applyOperation(a, op, c)).status === "needs-consent", null)
  ctx.check("service-never-run", L.planOperation(a, "service", c).status === "unsupported", null)
  await ctx.run(process.execPath, ["-e", "process.exit(0)"])
}

export async function happy(ctx) { await run(ctx, { inbox: false }) }
export async function failure(ctx) {
  await run(ctx, { inbox: true })
  ctx.expectFail(["wsl-detected"])
}


export async function live(ctx, target) {
  const { liveCase } = await import("../adapters/settings-case.mjs")
  await liveCase(ctx, target, "wsl", { version: "2.7.14", needNode: false, installs: false })
}
