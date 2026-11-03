// Task 17. A native agenv binary (Node SEA, scripts/build-native.mjs) runs where there is no
// checkout and no Node: it reports its pinned runtime, verifies every embedded resource against the
// digest recorded at build, prints the CLI help and lists the prerequisites the machine still lacks.
// The failure variant corrupts one installed resource, which must be refused by name, and removes
// every prerequisite from PATH, which init must name. Tier F builds and runs on this host with a
// PATH holding no Node; the live run pushes the binary into a restored clean guest, where no Node
// was ever installed. A build this host cannot finish (macOS signing elsewhere) is inconclusive.
import { existsSync, readdirSync, appendFileSync } from "node:fs"
import os from "node:os"
import path from "node:path"
import { ROOT } from "../helpers/harness.mjs"

export const name = "native-probe"
export const tier = "F"

const BUILD = path.join(ROOT, "scripts", "build-native.mjs")
const CORRUPT = "src/runtime.mjs"
const POWERSHELL = "C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe"
const psText = (text) => [POWERSHELL, "-NoProfile", "-NonInteractive", "-EncodedCommand", Buffer.from(text, "utf16le").toString("base64")]
const psQuote = (s) => "'" + String(s).replaceAll("'", "''") + "'"
const json = (text) => { try { return JSON.parse(text) } catch { return null } }
const downloads = () => process.env.AGENV_NODE_DOWNLOADS ?? path.join(os.tmpdir(), "agenv-node-dist")

async function build(ctx, target) {
  const out = ctx.tmp("native")
  const args = [BUILD, "--out", out, "--downloads", downloads(), ...(target ? ["--target", target] : [])]
  const r = await ctx.run(process.execPath, args, { timeoutMs: 600_000, expectExit: "any", inheritHome: true })
  const result = json(r.stdout.toString("utf8"))
  if (result?.status === "blocked") { ctx.inconclusive("native build blocked: " + result.reason); return null }
  ctx.check("build-built", r.record.exit === 0 && result?.status === "built" && existsSync(result.output ?? ""), { status: result?.status, reason: result?.reason, bytes: result?.bytes, sha256: result?.sha256, prerequisites: result?.prerequisites, runtime: result?.runtime })
  return result?.status === "built" ? result : null
}

// System directories only, minus any that hold a node binary, so the binary cannot lean on one.
function barePath() {
  const exe = process.platform === "win32" ? "node.exe" : "node"
  const dirs = process.platform === "win32" ? [path.join(process.env.SystemRoot ?? "C:\\Windows", "System32"), process.env.SystemRoot ?? "C:\\Windows"] : ["/usr/bin", "/bin", "/usr/sbin", "/sbin"]
  const kept = dirs.filter((d) => existsSync(d) && !existsSync(path.join(d, exe)))
  return { value: kept.join(path.delimiter), kept, dropped: dirs.filter((d) => !kept.includes(d)) }
}

function hostExecutor(ctx, binary) {
  const cwd = ctx.tmp("cwd")
  const bare = barePath()
  const env = (pathValue) => { const e = ctx.env(); for (const k of Object.keys(e)) if (k.toUpperCase() === "PATH") delete e[k]; e.PATH = pathValue; return e }
  return {
    bare,
    async run(args, { pathValue = bare.value } = {}) {
      const r = await ctx.run(binary, args, { cwd, env: env(pathValue), timeoutMs: 120_000, expectExit: "any" })
      return { exit: r.record.exit, stdout: r.stdout.toString("utf8"), stderr: r.stderr.toString("utf8") }
    },
    async nodeAbsent() {
      const exe = process.platform === "win32" ? "node.exe" : "node"
      return bare.kept.every((d) => !existsSync(path.join(d, exe)))
    },
    async corrupt(root) { appendFileSync(path.join(root, CORRUPT), "\n// corrupted\n"); return true },
  }
}

function guestExecutor(ctx, guest, binary, guestRun) {
  const win = guest.os === "windows"
  const call = async (argv) => { const r = await guestRun(ctx, guest, argv); return { exit: r?.exit ?? null, stdout: String(r?.stdout ?? ""), stderr: String(r?.stderr ?? "") } }
  return {
    bare: { value: "guest default" },
    async run(args, { pathValue } = {}) {
      if (win) return call(psText((pathValue !== undefined ? "$env:PATH = " + psQuote(pathValue) + "; " : "") + "& " + psQuote(binary) + " " + args.map(psQuote).join(" ") + "; exit $LASTEXITCODE"))
      return call(pathValue !== undefined ? ["/usr/bin/env", "PATH=" + pathValue, binary, ...args] : [binary, ...args])
    },
    async nodeAbsent() {
      const r = win ? await call(psText("if (Get-Command node -ErrorAction SilentlyContinue) { 'found' } else { 'absent' }")) : await call(["/bin/sh", "-c", "command -v node || echo absent"])
      return r.stdout.trim() === "absent"
    },
    async corrupt(root) {
      const file = win ? root + "\\" + CORRUPT.replaceAll("/", "\\") : root + "/" + CORRUPT
      const r = win ? await call(psText("Add-Content -LiteralPath " + psQuote(file) + " -Value '// corrupted'; 'ok'")) : await call(["/bin/sh", "-c", "printf '\\n// corrupted\\n' >> \"$1\" && echo ok", "sh", file])
      return r.stdout.trim() === "ok"
    },
  }
}

async function probe(ctx, x, built) {
  ctx.check("no-node-reachable", await x.nodeAbsent(), x.bare)
  const info1 = await x.run(["--native-info"])
  const a = json(info1.stdout)
  ctx.check("runs-without-node-or-checkout", info1.exit === 0 && a?.sea === true && a?.runtime === "v" + built.runtime && a?.payloadDigest === built.payloadDigest && a?.verified === true && !String(a?.applicationRoot ?? "").startsWith(ROOT), { exit: info1.exit, info: a, stderr: info1.stderr.slice(0, 400) })
  if (!a?.applicationRoot) return
  const info2 = json((await x.run(["--native-info"])).stdout)
  ctx.check("second-launch-reverifies-installed-copy", info2?.extracted === false && info2?.verified === true && info2?.applicationRoot === a.applicationRoot, info2)
  const help = await x.run(["--help"])
  ctx.check("cli-help-runs", help.exit === 0 && help.stdout.includes("Usage: agenv <command>"), { exit: help.exit, bytes: help.stdout.length })
  const init = await x.run(["init", "--json"])
  const j = json(init.stdout)
  const missing = (j?.recommendations ?? []).map((r) => r.id)
  ctx.check("remaining-prerequisites-reported", init.exit === 0 && Array.isArray(j?.recommendations), { exit: init.exit, missingOnThisMachine: missing, scriptInterpreters: built.prerequisites })
}

export async function happy(ctx) {
  const built = await build(ctx)
  if (!built) return
  if (process.platform === "darwin") ctx.notRun("clean-macos-guest", "no macOS guest exists in the lab, so the macOS binary stays unverified")
  await probe(ctx, hostExecutor(ctx, built.output), built)
}

export async function failure(ctx) {
  const built = await build(ctx)
  if (!built) return
  await failureProbe(ctx, hostExecutor(ctx, built.output), built)
}

async function failureProbe(ctx, x, built) {
  ctx.expectFail(["corrupted-resource-runs", "prerequisites-satisfied"])
  const info = json((await x.run(["--native-info"])).stdout)
  if (!info?.applicationRoot) { ctx.check("runs-without-node-or-checkout", false, info); return }
  // PATH emptied first: once the plant lands, every later launch is refused.
  const none = await x.run(["init", "--json"], { pathValue: "" })
  const j = json(none.stdout)
  const missing = (j?.recommendations ?? []).map((r) => r.id)
  ctx.check("prerequisites-satisfied", none.exit === 0 && missing.length === 0, { exit: none.exit, missing })
  ctx.check("missing-prerequisites-named", none.exit === 0 && ["git", "pwsh"].every((id) => missing.includes(id)), { missing })
  const bad = await x.corrupt(info.applicationRoot)
  const after = await x.run(["--help"])
  ctx.check("corrupted-resource-runs", bad && after.exit === 0, { exit: after.exit })
  ctx.check("corruption-refused-by-name", bad && after.exit === 5 && after.stderr.includes(CORRUPT), { exit: after.exit, stderr: after.stderr.slice(0, 400) })
}

// A library the dynamic loader cannot find stops the binary before Node starts, so the first launch
// may fail only on libraries the build declared; those are then installed as the planned action.
async function osPrerequisites(ctx, guest, dest, built, guestRun) {
  const declared = built.osPrerequisites ?? []
  const first = await guestRun(ctx, guest, [dest, "--native-info"])
  const lacking = [...String(first?.stderr ?? "").matchAll(/loading shared libraries: ([^:\s]+)/g)].map((m) => m[1])
  ctx.check("os-prerequisites-declared", lacking.every((lib) => declared.some((d) => d.library === lib)), { firstExit: first?.exit, lacking, declared: declared.map((d) => d.id) })
  const wanted = declared.filter((d) => lacking.includes(d.library))
  if (!wanted.length) return true
  const installed = await guestRun(ctx, guest, ["/usr/bin/sudo", "-n", "/usr/bin/env", "DEBIAN_FRONTEND=noninteractive", "/usr/bin/apt-get", "install", "-y", "-q", ...wanted.map((d) => d.install.apt)])
  if (installed?.exit !== 0) { ctx.inconclusive("could not install declared OS prerequisites " + wanted.map((d) => d.id).join(", ") + " (exit " + installed?.exit + ")"); return false }
  ctx.check("os-prerequisites-installable", true, { installed: wanted.map((d) => d.id) })
  return true
}

export async function live(ctx, target) {
  const { guestRun, lab, pickGuest, restoreGuest } = await import("../helpers/lab.mjs")
  const guest = pickGuest(target.guest)
  if (!guest) return ctx.inconclusive("no registered guest named " + target.guest)
  const win = guest.os === "windows"
  const built = await build(ctx, win ? "win-x64" : "linux-x64")
  if (!built) return
  if (!(await restoreGuest(ctx, guest))) return
  const dest = win ? "C:\\agenv-native\\agenv.exe" : "/var/tmp/agenv-native/agenv"
  const pushed = await lab(ctx, ["push", "--name", guest.name, "--src", built.output, "--dest", dest], { timeoutMs: 600_000 })
  ctx.check("binary-pushed-intact", pushed.record.exit === 0 && pushed.json?.sha256?.toLowerCase() === built.sha256, { sha256: pushed.json?.sha256, expected: built.sha256 })
  if (!win) await guestRun(ctx, guest, ["/bin/chmod", "0755", dest])
  const x = guestExecutor(ctx, guest, dest, guestRun)
  if (!win && !(await osPrerequisites(ctx, guest, dest, built, guestRun))) return
  if (target.variant === "failure") return failureProbe(ctx, x, built)
  await probe(ctx, x, built)
}
