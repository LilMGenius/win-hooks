// Scenario harness behind scripts/qa.mjs. A case is a module in test/cases/ exporting
// { name, tier, happy(ctx), failure(ctx), live?(ctx, guest) }. The harness spawns real
// processes without a shell, waits for their streams to close, records what it observed and
// decides the status from those observations alone, so a timeout, a null exit, an empty run
// or an unwritable receipt can never read as a pass.
import { spawn, spawnSync } from "node:child_process"
import { createHash, randomUUID } from "node:crypto"
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs"
import os from "node:os"
import path from "node:path"
import { fileURLToPath, pathToFileURL } from "node:url"

export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..")
export const CASES_DIR = path.join(ROOT, "test", "cases")
// Tier F: fixtures on the developer machine (simulated). Tier G: a clean guest restored from its
// base snapshot, the only tier that can promote a support cell. Tier H: the developer's own
// machine, regression evidence about an installed environment only.
export const TIERS = { F: "fixture", G: "clean-guest", H: "developer-host" }
export const VARIANTS = ["happy", "failure"]
export const RECEIPT_SCHEMA = "agenv-qa-receipt/1"

export const sha256 = (data) => createHash("sha256").update(data).digest("hex")

function killTree(child) {
  if (process.platform === "win32") spawnSync("taskkill", ["/PID", String(child.pid), "/T", "/F"], { windowsHide: true, stdio: "ignore" })
  else {
    try { process.kill(-child.pid, "SIGKILL") } catch { child.kill("SIGKILL") }
  }
}

// Spawns exe with an argument array, never a shell string. Resolves once both streams closed,
// so the recorded digests cover the whole output.
export function runProcess(exe, args = [], { cwd, env, timeoutMs = 60_000, input } = {}) {
  return new Promise((resolve) => {
    const start = new Date()
    const out = []
    const err = []
    let timedOut = false
    let spawnError = null
    let child
    let timer
    const finish = (code, signal) => {
      clearTimeout(timer)
      const end = new Date()
      const stdout = Buffer.concat(out)
      const stderr = Buffer.concat(err)
      const record = {
        command: [exe, ...args],
        cwd: cwd ?? process.cwd(),
        start: start.toISOString(),
        end: end.toISOString(),
        durationMs: end - start,
        exit: typeof code === "number" ? code : null,
        signal: signal ?? null,
        timedOut,
        error: spawnError ? spawnError.code ?? spawnError.message : null,
        stdout: { bytes: stdout.length, sha256: sha256(stdout) },
        stderr: { bytes: stderr.length, sha256: sha256(stderr) },
      }
      if (record.exit !== 0 && stderr.length) record.stderrTail = stderr.subarray(Math.max(0, stderr.length - 400)).toString("utf8")
      resolve({ record, stdout, stderr })
    }
    try {
      child = spawn(exe, args, { cwd, env, windowsHide: true, shell: false, detached: process.platform !== "win32", stdio: ["pipe", "pipe", "pipe"] })
    } catch (e) {
      spawnError = e
      return finish(null, null)
    }
    timer = setTimeout(() => { timedOut = true; if (child.pid) killTree(child) }, timeoutMs)
    child.stdout.on("data", (b) => out.push(b))
    child.stderr.on("data", (b) => err.push(b))
    child.on("error", (e) => { spawnError = e })
    child.on("close", (code, signal) => finish(code, signal))
    child.stdin.on("error", () => {})
    if (input !== undefined) child.stdin.end(input)
    else child.stdin.end()
  })
}

export class Context {
  constructor({ caseName, variant, tier, params = {}, live = null }) {
    this.caseName = caseName
    this.variant = variant
    this.tier = tier
    this.params = params
    this.live = live
    this.commands = []
    this.checks = []
    this.inconclusiveReasons = []
    this.notRunChecks = []
    this.expectedFailures = null
    this.guest = null
    // The native realpath: macOS hands out /var/... for a directory at /private/var/..., and a
    // The Windows runner hands out an 8.3 profile alias (RUNNER~1) where every tool prints the long name.
    this.root = realpathSync.native(mkdtempSync(path.join(os.tmpdir(), "agenv-qa-")))
    this.home = this.tmp("home")
  }

  tmp(label = "t") {
    return realpathSync.native(mkdtempSync(path.join(this.root, label + "-")))
  }

  // Environment for a child whose HOME, profile and XDG roots point into the temp root, so a
  // case never reads or writes the operator's home unless a command opts in with inheritHome.
  env(extra = {}) {
    const h = this.home
    const isolated = {
      HOME: h, USERPROFILE: h, APPDATA: path.join(h, "AppData", "Roaming"), LOCALAPPDATA: path.join(h, "AppData", "Local"),
      XDG_CONFIG_HOME: path.join(h, ".config"), XDG_DATA_HOME: path.join(h, ".local", "share"), XDG_CACHE_HOME: path.join(h, ".cache"),
      GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: path.join(h, ".gitconfig"),
      GIT_AUTHOR_NAME: "agenv-qa", GIT_AUTHOR_EMAIL: "qa@agenv.invalid", GIT_COMMITTER_NAME: "agenv-qa", GIT_COMMITTER_EMAIL: "qa@agenv.invalid",
    }
    return { ...process.env, ...isolated, ...extra }
  }

  // expectExit names the exit the case expects (default 0, or "any" when a check judges it);
  // a command ending any other way fails the run even when every check holds.
  async run(exe, args = [], { cwd, env, timeoutMs, input, inheritHome = false, expectExit = 0 } = {}) {
    const childEnv = env ?? (inheritHome ? process.env : this.env())
    const result = await runProcess(exe, args, { cwd, env: childEnv, timeoutMs, input })
    result.record.inheritHome = inheritHome
    result.record.expectExit = expectExit
    this.commands.push(result.record)
    return result
  }

  check(id, ok, detail = null) {
    this.checks.push({ id, ok: ok === true, detail })
    return ok === true
  }

  inconclusive(reason) {
    this.inconclusiveReasons.push(reason)
  }

  // A check this run did not perform, named with why, so a receipt never implies coverage it lacks.
  notRun(id, reason) {
    this.notRunChecks.push({ id, reason })
  }

  // A failure variant names the checks its planted defects must break; it matches its
  // expectation only when exactly those fail, so a detector that stops catching its plant shows.
  expectFail(ids) {
    this.expectedFailures = [...ids].sort()
  }

  cleanup() {
    try { rmSync(this.root, { recursive: true, force: true, maxRetries: 3 }) } catch {}
  }
}

// Status from observations only. pass needs at least one command and one check, every command
// finished inside its watchdog with a numeric exit the case declared, and every check true.
export function decide(ctx) {
  if (ctx.inconclusiveReasons.length) return "inconclusive"
  if (ctx.commands.length === 0 || ctx.checks.length === 0) return "unmeasured"
  const finished = ctx.commands.every((c) => typeof c.exit === "number" && !c.timedOut && (c.expectExit === "any" || c.exit === c.expectExit))
  return finished && ctx.checks.every((c) => c.ok) ? "pass" : "fail"
}

export function expectation(ctx, status) {
  if (ctx.variant === "happy") return { expected: "pass", ok: status === "pass" }
  if (status !== "fail") return { expected: "fail", ok: false }
  if (!ctx.expectedFailures) return { expected: "fail", ok: true }
  const failed = ctx.checks.filter((c) => !c.ok).map((c) => c.id).sort()
  const same = failed.length === ctx.expectedFailures.length && failed.every((id, i) => id === ctx.expectedFailures[i])
  return { expected: "fail", expectedFailures: ctx.expectedFailures, observedFailures: failed, ok: same }
}

// A tier-G receipt must say which backend restored which guest from which snapshot, and that the
// restore came before the run; without that it cannot be told apart from a dirty guest.
export function validateGuestRecord(guest) {
  const missing = ["backend", "guestName", "guestBuild", "snapshotId", "restoredAt", "runStartedAt"].filter((k) => !guest?.[k])
  if (missing.length) return "guest record lacks " + missing.join(", ")
  if (!(Date.parse(guest.restoredAt) <= Date.parse(guest.runStartedAt))) return "restore does not precede the run"
  if (guest.evaluation && !guest.evaluation.expires) return "evaluation guest lacks its expiry"
  if (guest.evaluation?.expires && Date.parse(guest.evaluation.expires) < Date.parse(guest.runStartedAt)) return "evaluation expired before the run"
  return null
}

export function buildReceipt(ctx, { start, end }) {
  let status = decide(ctx)
  let rejected = null
  if (ctx.tier === "G" && status !== "inconclusive") {
    rejected = validateGuestRecord(ctx.guest)
    if (rejected) status = "fail"
  }
  return {
    schema: RECEIPT_SCHEMA,
    runId: randomUUID(),
    case: ctx.caseName,
    variant: ctx.variant,
    tier: ctx.tier,
    tierLabel: TIERS[ctx.tier],
    simulated: ctx.tier === "F",
    live: ctx.live,
    host: { platform: process.platform, arch: process.arch, node: process.version },
    start: start.toISOString(),
    end: end.toISOString(),
    commands: ctx.commands,
    checks: ctx.checks,
    notRun: ctx.notRunChecks,
    inconclusive: ctx.inconclusiveReasons,
    guest: ctx.guest,
    guestRejected: rejected,
    status,
    ...expectation(ctx, status),
  }
}

// Writes beside the target and renames over it, then reads it back: a receipt the runner could
// not replace is an error, never an older file left looking current. A tier-G pass without a
// complete guest record is refused outright.
export function writeReceipt(dir, receipt) {
  if (receipt.tier === "G" && receipt.status === "pass") {
    const why = validateGuestRecord(receipt.guest)
    if (why) throw Object.assign(new Error("receipt rejected: " + why), { code: "RECEIPT_REJECTED" })
  }
  mkdirSync(dir, { recursive: true })
  const file = path.join(dir, receipt.variant + ".json")
  const tmp = file + "." + receipt.runId + ".tmp"
  writeFileSync(tmp, JSON.stringify(receipt, null, 2) + "\n")
  try {
    renameSync(tmp, file)
  } catch (e) {
    rmSync(tmp, { force: true })
    throw Object.assign(new Error("could not replace " + file + ": " + e.code), { code: "RECEIPT_STALE" })
  }
  const back = JSON.parse(readFileSync(file, "utf8"))
  if (back.runId !== receipt.runId) throw Object.assign(new Error("receipt at " + file + " is not this run's"), { code: "RECEIPT_STALE" })
  return file
}

export async function loadCases(dir = CASES_DIR) {
  let files = []
  try { files = readdirSync(dir).filter((f) => f.endsWith(".mjs")).sort() } catch {}
  const cases = new Map()
  for (const f of files) {
    const mod = await import(pathToFileURL(path.join(dir, f)).href)
    const name = f.slice(0, -4)
    if (mod.name !== name) throw new Error(f + " exports name " + JSON.stringify(mod.name))
    if (!TIERS[mod.tier]) throw new Error(f + " declares unknown tier " + JSON.stringify(mod.tier))
    for (const v of VARIANTS) if (typeof mod[v] !== "function") throw new Error(f + " lacks a " + v + " variant")
    cases.set(name, mod)
  }
  return cases
}

export async function runCase(mod, { variant, params = {}, live = null, timeoutMs = 600_000 }) {
  const tier = live ? "G" : typeof mod.tierFor === "function" ? mod.tierFor(variant) : mod.tier
  const ctx = new Context({ caseName: mod.name, variant, tier, params, live })
  const start = new Date()
  let watchdog
  try {
    const body = live ? mod.live(ctx, live) : mod[variant](ctx)
    const timeout = new Promise((_, reject) => { watchdog = setTimeout(() => reject(new Error("case exceeded " + timeoutMs + " ms")), timeoutMs) })
    await Promise.race([body, timeout])
  } catch (e) {
    ctx.check("case-completed", false, String(e?.message ?? e))
  } finally {
    clearTimeout(watchdog)
  }
  const receipt = buildReceipt(ctx, { start, end: new Date() })
  ctx.cleanup()
  return receipt
}
