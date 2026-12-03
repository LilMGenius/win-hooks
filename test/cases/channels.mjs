// Task 40's channels as a repeatable case. The npm tarball npm pack makes from the allowlist runs
// through npx from an empty folder with no checkout around it, and its load plan for a disposable
// profile must equal the plan bin/agenv.mjs makes for the same profile (and the native binary's,
// when a release candidate is given). Every skill must point to the one install reference, which
// must name no anonymous clone, raw file URL or public release page. Failure removes the engine
// from a skill-only home (a skill must still point somewhere that resolves) and plants a private
// file in the package (npm pack must refuse it through package-check).
import { execFileSync } from "node:child_process"
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync, rmSync, cpSync } from "node:fs"
import path from "node:path"
import { ROOT } from "../helpers/harness.mjs"

export const name = "channels"
export const tier = "F"

const NPM = process.platform === "win32" ? path.join(path.dirname(process.execPath), "node_modules", "npm", "bin", "npm-cli.js") : null
const npm = (ctx, args, opts = {}) => (NPM ? ctx.run(process.execPath, [NPM, ...args], { timeoutMs: 600_000, ...opts }) : ctx.run("/usr/bin/env", ["npm", ...args], { timeoutMs: 600_000, ...opts }))
const npx = (ctx, args, opts = {}) => (NPM ? ctx.run(process.execPath, [path.join(path.dirname(NPM), "npx-cli.js"), ...args], { timeoutMs: 600_000, ...opts }) : ctx.run("/usr/bin/env", ["npx", ...args], { timeoutMs: 600_000, ...opts }))
const put = (root, rel, text) => { mkdirSync(path.dirname(path.join(root, rel)), { recursive: true }); writeFileSync(path.join(root, rel), text) }

function profile(ctx) {
  const dataRoot = ctx.tmp("data")
  put(dataRoot, "manifest.json", JSON.stringify({ files: [{ repo: "configs/tool/settings.json", live: "{HOME}/.tool/settings.json" }], dirs: [] }))
  put(dataRoot, "configs/tool/settings.json", '{"theme":"dark"}')
  return dataRoot
}

const planOf = (r) => { try { const j = JSON.parse(r.stdout.toString()); return j.plan?.actions?.map((a) => a.operation + " " + a.target) ?? null } catch { return null } }

export async function pack(ctx) {
  const out = ctx.tmp("pack")
  const r = await npm(ctx, ["pack", "--json", "--pack-destination", out], { cwd: ROOT })
  // npm 10 prints an array of packages, npm 11 an object keyed by package name.
  const parsed = JSON.parse(r.stdout.toString())
  const meta = Array.isArray(parsed) ? parsed[0] : Object.values(parsed)[0]
  return { tarball: path.join(out, meta.filename), meta }
}

export async function happy(ctx) {
  const env = ctx.env()
  delete env.AGENV_DATA_ROOT
  const { tarball, meta } = await pack(ctx)
  const allow = JSON.parse(readFileSync(path.join(ROOT, "packaging", "allowlist.json"), "utf8")).include
  const roots = [...new Set(meta.files.map((f) => (f.path.includes("/") ? f.path.split("/")[0] + "/" : f.path)))].sort()
  const version = JSON.parse(readFileSync(path.join(ROOT, "package.json"), "utf8")).version
  ctx.check("tarball-matches-allowlist", meta.name === "show-me-the-env" && meta.version === version && meta.files.every((f) => f.path === "package.json" || allow.some((a) => (a.endsWith("/") ? f.path.startsWith(a) : f.path === a))) && meta.files.some((f) => f.path === "references/install.md"), { roots, version: meta.version })
  const dataRoot = profile(ctx)
  const empty = ctx.tmp("empty")
  const viaNpx = await npx(ctx, ["--yes", "--package", tarball, "agenv", "load", "--data-root", dataRoot, "--json"], { cwd: empty, env, expectExit: 3 })
  const viaBin = await ctx.run(process.execPath, [path.join(ROOT, "bin", "agenv.mjs"), "load", "--data-root", dataRoot, "--json"], { env, expectExit: 3 })
  ctx.check("npx-plan-equals-bin-plan", planOf(viaNpx) !== null && JSON.stringify(planOf(viaNpx)) === JSON.stringify(planOf(viaBin)), { npx: planOf(viaNpx), bin: planOf(viaBin) })
  const native = process.env.AGENV_RC_DIR && readdirSync(process.env.AGENV_RC_DIR).find((f) => /^agenv(\.exe)?$/.test(f))
  if (native) {
    const viaNative = await ctx.run(path.join(process.env.AGENV_RC_DIR, native), ["load", "--data-root", dataRoot, "--json"], { env, expectExit: 3 })
    ctx.check("native-plan-equals-bin-plan", JSON.stringify(planOf(viaNative)) === JSON.stringify(planOf(viaBin)), { native: planOf(viaNative) })
  } else ctx.notRun("native-plan-equals-bin-plan", "no release candidate folder named in AGENV_RC_DIR")
  const skills = readdirSync(path.join(ROOT, "skills")).map((s) => [s, readFileSync(path.join(ROOT, "skills", s, "SKILL.md"), "utf8")])
  ctx.check("every-skill-points-to-one-install-route", skills.every(([, t]) => /references\/install\.md/.test(t) && !/\b(curl|irm|iwr|Invoke-WebRequest|bootstrap\.ps1|git clone)\b/.test(t)), skills.filter(([, t]) => !/references\/install\.md/.test(t)).map(([s]) => s))
  const install = readFileSync(path.join(ROOT, "references", "install.md"), "utf8")
  ctx.check("install-route-works-while-private", !/raw\.githubusercontent|github\.com\/[^ ]+\/releases|git clone https?:\/\/|npm install -g show-me-the-env\b|npx show-me-the-env\b/.test(install) && /gh repo clone/.test(install), null)
}

export async function failure(ctx) {
  const env = ctx.env()
  delete env.AGENV_DATA_ROOT
  const noEngine = await ctx.run(process.execPath, ["-e", "process.exit(require('child_process').spawnSync('agenv', ['--help'], { shell: false }).error ? 9 : 0)"], { env: { ...env, PATH: ctx.tmp("nopath"), Path: undefined }, expectExit: "any" })
  ctx.check("engine-found-without-install", noEngine.record.exit === 0, { exit: noEngine.record.exit })
  const skill = readFileSync(path.join(ROOT, "skills", "load", "SKILL.md"), "utf8")
  ctx.check("skill-points-to-install-route", /agenv --help/.test(skill) && /references\/install\.md/.test(skill) && existsSync(path.join(ROOT, "references", "install.md")), null)
  const copy = ctx.tmp("leaky")
  for (const part of ["package.json", "packaging", "scripts", "bin", "src", "schemas", "adapters", "profiles", "skills", "references", ".claude-plugin", "README.md", "manifest.json", "support.json", "launchers"]) if (existsSync(path.join(ROOT, part))) cpSync(path.join(ROOT, part), path.join(copy, part), { recursive: true })
  mkdirSync(path.join(copy, "ui", "dist"), { recursive: true })
  put(copy, "skills/load/notes.txt", "AGENV_CANARY_" + "PK7Q2W9X planted")
  execFileSync("git", ["init", "-q", copy]); execFileSync("git", ["-C", copy, "add", "-A"])
  const checked = await ctx.run(process.execPath, [path.join(copy, "scripts", "package-check.mjs"), "--root", copy], { env, expectExit: "any" })
  ctx.check("private-payload-packed", checked.record.exit === 0, { exit: checked.record.exit })
  ctx.check("private-payload-refused", checked.record.exit !== 0 && /canary/i.test(checked.stderr.toString() + checked.stdout.toString()), { exit: checked.record.exit, out: (checked.stderr.toString() + checked.stdout.toString()).slice(0, 300) })
  ctx.expectFail(["engine-found-without-install", "private-payload-packed"])
}

// Tier G: the packed tarball and a disposable profile go to a clean Windows guest that has only the
// pinned official Node zip; npx runs the tarball from an empty folder, its plan must name the
// profile's file, and the approved load must write it. Nothing is published.
export async function live(ctx, target) {
  if (target.variant === "failure") return ctx.inconclusive("the failure variant runs at tier F")
  const { pickGuest, restoreGuest, guestRun, lab } = await import("../helpers/lab.mjs")
  const { download } = await import("../../src/download.mjs")
  const os = await import("node:os")
  const guest = pickGuest(target.guest)
  if (!guest || guest.os !== "windows") return ctx.inconclusive("no registered Windows guest named " + target.guest)
  const NODE = { file: "node-v22.11.0-win-x64.zip", sha256: "905373a059aecaf7f48c1ce10ffbd5334457ca00f678747f19db5ea7d256c236" }
  const zip = await download({ url: "https://nodejs.org/dist/v22.11.0/" + NODE.file, sha256: NODE.sha256, cacheDir: path.join(os.tmpdir(), "agenv-node-cache") })
  const { tarball } = await pack(ctx)
  const dataRoot = profile(ctx)
  if (!(await restoreGuest(ctx, guest))) return
  const base = "C:\\agenv-run"
  for (const [src, dest] of [[zip.path, base + "\\node.zip"], [tarball, base + "\\agenv.tgz"], [dataRoot, base + "\\profile"]]) {
    const pushed = await lab(ctx, ["push", "--name", guest.name, "--src", src, "--dest", dest], { timeoutMs: 600_000 })
    ctx.check("pushed-" + path.basename(dest), pushed.record.exit === 0 && pushed.json?.dest === dest, pushed.json)
  }
  const PS = "C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe"
  const ps = (t) => [PS, "-NoProfile", "-NonInteractive", "-EncodedCommand", Buffer.from(t, "utf16le").toString("base64")]
  const nodeDir = base + "\\node\\node-v22.11.0-win-x64"
  const unpacked = await guestRun(ctx, guest, ps("Expand-Archive -LiteralPath " + base + "\\node.zip -DestinationPath " + base + "\\node -Force; New-Item -ItemType Directory -Force " + base + "\\empty | Out-Null; 'ok'"))
  ctx.check("node-unpacked", unpacked?.exit === 0, { exit: unpacked?.exit })
  const npxRun = async (...args) => {
    const r = await guestRun(ctx, guest, ps("$env:Path = '" + nodeDir + ";' + $env:Path; Set-Location " + base + "\\empty; & '" + nodeDir + "\\node.exe' '" + nodeDir + "\\node_modules\\npm\\bin\\npx-cli.js' --yes --package " + base + "\\agenv.tgz agenv " + args.join(" ") + " --json --state-root " + base + "\\state 2>$null"))
    let json = null
    try { json = JSON.parse((r?.stdout ?? "").slice((r?.stdout ?? "").indexOf("{"))) } catch {}
    return { exit: r?.exit, json }
  }
  const plan = await npxRun("load", "--data-root", base + "\\profile")
  ctx.check("guest-npx-plans", plan.json?.status === "needs-consent" && plan.json?.plan?.actions?.length === 1, { exit: plan.exit, status: plan.json?.status })
  const applied = await npxRun("load", "--data-root", base + "\\profile", "--approve", plan.json?.plan?.digest ?? "0")
  const content = await guestRun(ctx, guest, ps("Get-Content -Raw (Join-Path $env:USERPROFILE '.tool\\settings.json')"))
  ctx.check("guest-npx-load-writes", applied.json?.status === "changed" && /"theme":"dark"/.test(content?.stdout ?? ""), { status: applied.json?.status, stdout: (content?.stdout ?? "").slice(0, 100) })
}

