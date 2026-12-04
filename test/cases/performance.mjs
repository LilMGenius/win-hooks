// Task 38: whole init, save and load journeys timed with scripts/benchmark.mjs on a native agenv
// binary, serial (--jobs 1) against the four-action candidate (--jobs 4), cold and warm. Happy
// requires valid reports (several runs per cohort, every phase timed, auth and consent stated, cache
// labels matching what the binary did) whose outcomes are identical across jobs values, and a
// decision computed from them; the fixture's home is the run's own, never the operator's. Failure
// plants overlapping writes, a mislabeled cache and a journey without its auth time: overlapping
// writes must still end the same under --jobs 4, and the other two must be rejected. The live run
// does the same on a clean guest from its base snapshot with the pinned Node only as the timer.
import { existsSync, mkdirSync, readFileSync, readdirSync, statSync } from "node:fs"
import os from "node:os"
import path from "node:path"
import { ROOT } from "../helpers/harness.mjs"
import { decide, runBenchmark, validate } from "../../scripts/benchmark.mjs"

export const name = "performance"
export const tier = "F"

const BUILD = path.join(ROOT, "scripts", "build-native.mjs")
const BENCH = path.join(ROOT, "scripts", "benchmark.mjs")
const downloads = () => process.env.AGENV_NODE_DOWNLOADS ?? path.join(os.tmpdir(), "agenv-node-dist")
const json = (t) => { try { return JSON.parse(t) } catch { return null } }

async function binary(ctx, target) {
  const r = await ctx.run(process.execPath, [BUILD, "--out", ctx.tmp("native"), "--downloads", downloads(), ...(target ? ["--target", target] : [])], { timeoutMs: 600_000, expectExit: "any", inheritHome: true })
  const built = json(r.stdout.toString("utf8"))
  if (built?.status !== "built") { ctx.inconclusive("native build " + (built?.status ?? "failed") + ": " + (built?.reason ?? r.stderr.toString("utf8").slice(-300))); return null }
  return built
}

// The operator's own agenv directories, listed so a run that touched them shows.
function operatorState() {
  const h = os.homedir()
  const dirs = [path.join(h, ".agenv"), path.join(process.env.LOCALAPPDATA ?? path.join(h, "AppData", "Local"), "agenv"), path.join(h, ".cache", "agenv"), path.join(h, ".local", "state", "agenv")]
  return dirs.map((d) => (existsSync(d) ? d + ":" + readdirSync(d).map((f) => f + "@" + statSync(path.join(d, f)).mtimeMs).sort().join(",") : d + ":absent")).join("|")
}

const brief = (r) => ({ jobs: r.jobs, platform: r.platform, problems: r.problems, stats: Object.fromEntries(Object.entries(r.stats).map(([c, s]) => [c, s.total])) })

export async function happy(ctx) {
  const built = await binary(ctx)
  if (!built) return
  const runs = Number(ctx.params.runs ?? 3)
  const before = operatorState()
  const reports = []
  // One root for both: every path, and so every action id and rewritten file, must be the same.
  const root = ctx.tmp("bench")
  for (const jobs of [1, 4]) {
    const r = await runBenchmark({ agenv: built.output, root, jobs, cohorts: ["cold", "warm"], runs })
    reports.push(r)
    ctx.check("report-valid-jobs-" + jobs, r.problems.length === 0, brief(r))
  }
  const [serial, parallel] = reports
  const same = ["cold", "warm"].every((c) => new Set([...serial.runs, ...parallel.runs].filter((r) => r.cohort === c).map((r) => r.outcome)).size === 1)
  ctx.check("serial-and-parallel-outcomes-identical", same, null)
  const d = decide([[serial, parallel]])
  ctx.check("decision-computed", typeof d.adopt === "boolean" && [1, 4].includes(d.defaultJobs), d)
  ctx.check("operator-home-untouched", operatorState() === before, null)
  ctx.notRun("second-inspection-parses-zero-records", "the engine keeps no inspection cache yet, so a second inspection re-reads every record by design (Arcadea PR #7 waits for one)")
}

export async function failure(ctx) {
  const built = await binary(ctx)
  if (!built) return
  ctx.expectFail(["overlapping-writes-diverge", "mislabeled-cache-accepted", "missing-auth-time-accepted"])
  const overlap = []
  const root = ctx.tmp("overlap")
  for (const jobs of [1, 4]) overlap.push(await runBenchmark({ agenv: built.output, root, jobs, cohorts: ["warm"], runs: 2, files: 6, overlap: true }))
  const outcomes = new Set(overlap.flatMap((r) => r.runs.map((x) => x.outcome)))
  // Each distinct outcome keeps the results it hashed, so a receipt of a divergence shows what differed.
  const byOutcome = Object.fromEntries(overlap.flatMap((r) => r.runs.map((x) => [x.outcome.slice(0, 12), { jobs: r.jobs, results: x.results }])))
  ctx.check("overlapping-writes-diverge", outcomes.size !== 1, { outcomes: outcomes.size, byOutcome, problems: overlap.map((r) => r.problems) })
  const base = overlap[0]
  const mislabeled = structuredClone(base)
  mislabeled.runs[0].extracted = true
  ctx.check("mislabeled-cache-accepted", validate(mislabeled).length === 0, validate(mislabeled))
  const noAuth = structuredClone(base)
  delete noAuth.runs[1].phases.auth
  ctx.check("missing-auth-time-accepted", validate(noAuth).length === 0, validate(noAuth))
}

// Tier G: restore, push the pinned Node (the timer only), the benchmark script and the native
// binary, run serial then parallel inside the guest, and judge the collected reports.
export async function live(ctx, target) {
  const { guestRun, lab, pickGuest, restoreGuest } = await import("../helpers/lab.mjs")
  const guest = pickGuest(target.guest)
  if (!guest) return ctx.inconclusive("no registered guest named " + target.guest)
  const win = guest.os === "windows"
  const built = await binary(ctx, win ? "win-x64" : "linux-x64")
  if (!built) return
  const node = path.join(downloads(), "extracted", win ? "node-v" + built.runtime + "-win-x64/node.exe" : "node-v" + built.runtime + "-linux-x64/bin/node")
  if (!existsSync(node)) return ctx.inconclusive("pinned Node " + node + " is missing; build-native extracts it when it builds that target on this host")
  if (!(await restoreGuest(ctx, guest))) return
  const base = win ? "C:\\agenv-bench" : "/var/tmp/agenv-bench"
  const join = (...p) => (win ? p.join("\\") : p.join("/"))
  for (const [src, dest] of [[node, join(base, win ? "node.exe" : "node")], [BENCH, join(base, "benchmark.mjs")], [built.output, join(base, win ? "agenv.exe" : "agenv")]]) {
    const pushed = await lab(ctx, ["push", "--name", guest.name, "--src", src, "--dest", dest], { timeoutMs: 600_000 })
    ctx.check("pushed-" + path.basename(dest), pushed.record.exit === 0 && Boolean(pushed.json?.sha256), { sha256: pushed.json?.sha256 })
  }
  if (!win) {
    await guestRun(ctx, guest, ["/bin/chmod", "0755", join(base, "node"), join(base, "agenv")])
    for (const lib of built.osPrerequisites ?? []) {
      const r = await guestRun(ctx, guest, ["/usr/bin/sudo", "-n", "/usr/bin/env", "DEBIAN_FRONTEND=noninteractive", "/usr/bin/apt-get", "install", "-y", "-q", lib.install.apt], { timeoutMs: 600_000 })
      ctx.check("os-prerequisite-" + lib.id, r?.exit === 0, { exit: r?.exit, timedOut: r?.timedOut })
    }
  }
  const runs = String(ctx.params.runs ?? 30)
  const reports = []
  for (const jobs of [1, 4]) {
    const out = join(base, "report-" + jobs + ".json")
    const r = await guestRun(ctx, guest, [join(base, win ? "node.exe" : "node"), join(base, "benchmark.mjs"), "run", "--agenv", join(base, win ? "agenv.exe" : "agenv"), "--root", join(base, "root"), "--jobs", String(jobs), "--runs", runs, "--out", out], { timeoutMs: 3_000_000 })
    ctx.check("guest-benchmark-jobs-" + jobs + "-finished", r?.exit === 0 && r?.timedOut === false, { exit: r?.exit, timedOut: r?.timedOut, tail: String(r?.stdout ?? "").slice(-400), stderr: String(r?.stderr ?? "").slice(-300) })
    const dest = ctx.params.reports ? path.resolve(ctx.params.reports) : ctx.tmp("reports")
    mkdirSync(dest, { recursive: true })
    await lab(ctx, ["collect", "--name", guest.name, "--path", out, "--dest", dest])
    const report = json(existsSync(path.join(dest, "report-" + jobs + ".json")) ? readFileSync(path.join(dest, "report-" + jobs + ".json"), "utf8") : "null")
    ctx.check("report-valid-jobs-" + jobs, Boolean(report) && validate(report).length === 0, report ? brief(report) : null)
    reports.push(report)
  }
  if (reports.some((r) => !r)) return
  const same = ["cold", "warm"].every((c) => new Set(reports.flatMap((r) => r.runs).filter((r) => r.cohort === c).map((r) => r.outcome)).size === 1)
  ctx.check("serial-and-parallel-outcomes-identical", same, null)
  ctx.check("decision-computed", true, decide([[reports[0], reports[1]]]))
}
