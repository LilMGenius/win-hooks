#!/usr/bin/env node
// Times whole init, save and load journeys of one agenv binary on pinned fixture inputs (task 38).
//   node scripts/benchmark.mjs run --agenv <exe> --root <dir> --jobs 1|4 [--cohort all|cold|warm] [--runs 30] [--files 24] [--overlap] --out <report.json>
//   node scripts/benchmark.mjs compare <serial.json> <parallel.json> [<serial.json> <parallel.json> ...]
// One journey is: start (--native-info), init on an empty data root, doctor, load plan, consent,
// load apply at --jobs, a no-op load, one edited file, save preview, consent, save apply. Every run
// uses the same paths under --root, reset before it, so a plan digest and the resulting trees are
// comparable across runs and jobs values. "cold" also empties the binary's extraction cache, so the
// first launch extracts its payload; "warm" keeps it. The fixture is configuration only: no download
// and no sign-in, which the report states as zero bytes and zero auth time rather than leaving out.
// compare adopts --jobs 4 only when every cohort on every pair ends in the same outcomes, has a
// lower median and a p95 no more than 5% above serial.
import { spawn } from "node:child_process"
import { createHash } from "node:crypto"
import { cpSync, existsSync, mkdirSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs"
import os from "node:os"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { parseArgs } from "node:util"

export const SCHEMA = "agenv-benchmark/1"
export const PHASES = ["start", "init", "doctor", "load-plan", "consent", "load-apply", "noop", "save-preview", "save-apply", "auth"]
const sha256 = (b) => createHash("sha256").update(b).digest("hex")

const rank = (sorted, p) => sorted[Math.min(sorted.length - 1, Math.ceil(p * sorted.length) - 1)]
function stat(values) {
  const v = [...values].sort((a, b) => a - b)
  return { n: v.length, median: rank(v, 0.5), p95: rank(v, 0.95), min: v[0], max: v.at(-1) }
}

export function summarize(runs) {
  const out = {}
  for (const cohort of [...new Set(runs.map((r) => r.cohort))]) {
    const rs = runs.filter((r) => r.cohort === cohort)
    out[cohort] = { total: stat(rs.map((r) => r.totalMs)) }
    for (const p of PHASES) out[cohort][p] = stat(rs.map((r) => r.phases[p]?.ms ?? NaN))
  }
  return out
}

export function validate(report) {
  const problems = []
  if (report.schema !== SCHEMA) problems.push("schema is not " + SCHEMA)
  for (const cohort of [...new Set(report.runs.map((r) => r.cohort))]) {
    const rs = report.runs.filter((r) => r.cohort === cohort)
    if (rs.length < 2) problems.push(cohort + " has " + rs.length + " run; one run is not a measurement")
    const outcomes = new Set(rs.map((r) => r.outcome))
    if (outcomes.size !== 1) problems.push(cohort + " runs ended in " + outcomes.size + " different outcomes")
    for (const [i, r] of rs.entries()) {
      for (const p of PHASES) if (typeof r.phases[p]?.ms !== "number" || !Number.isFinite(r.phases[p].ms)) problems.push(cohort + " run " + i + " lacks the " + p + " phase")
      if (cohort === "warm" && r.extracted !== false) problems.push(cohort + " run " + i + " is labeled warm but extracted its payload")
      if (cohort === "cold" && r.extracted !== true) problems.push(cohort + " run " + i + " is labeled cold but found its payload already extracted")
      if (typeof r.interventions !== "number" || typeof r.downloadBytes !== "number") problems.push(cohort + " run " + i + " lacks interventions or download bytes")
      for (const [p, ph] of Object.entries(r.phases)) if (ph.exit !== undefined && ph.exit !== ph.expect && ph.expect !== undefined) problems.push(cohort + " run " + i + " " + p + " exited " + ph.exit + ", expected " + ph.expect)
    }
  }
  return problems
}

// pairs: [[serialReport, parallelReport], ...], one pair per machine.
export function decide(pairs) {
  const reasons = []
  for (const [serial, parallel] of pairs) {
    const where = serial.platform ?? "?"
    for (const cohort of Object.keys(serial.stats)) {
      const a = serial.stats[cohort]?.total
      const b = parallel.stats[cohort]?.total
      if (!b) { reasons.push(where + " " + cohort + ": no parallel runs"); continue }
      const oa = new Set(serial.runs.filter((r) => r.cohort === cohort).map((r) => r.outcome))
      const ob = new Set(parallel.runs.filter((r) => r.cohort === cohort).map((r) => r.outcome))
      if (oa.size !== 1 || ob.size !== 1 || [...oa][0] !== [...ob][0]) reasons.push(where + " " + cohort + ": outcomes differ between --jobs " + serial.jobs + " and --jobs " + parallel.jobs)
      if (!(b.median < a.median)) reasons.push(where + " " + cohort + ": median " + b.median + " ms is not below " + a.median + " ms")
      if (b.p95 > a.p95 * 1.05) reasons.push(where + " " + cohort + ": p95 " + b.p95 + " ms exceeds " + a.p95 + " ms by more than 5%")
    }
  }
  return { adopt: reasons.length === 0, defaultJobs: reasons.length === 0 ? 4 : 1, reasons }
}

function treeDigest(root) {
  const h = createHash("sha256")
  const walk = (d) => {
    if (!existsSync(d)) return
    for (const e of readdirSync(d, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      const f = path.join(d, e.name)
      h.update(path.relative(root, f).replaceAll("\\", "/") + "\0")
      if (e.isDirectory()) walk(f); else h.update(sha256(readFileSync(f)) + "\n")
    }
  }
  walk(root)
  return h.digest("hex")
}

// The pinned input: N small configuration files, and with --overlap two more that write one file.
export function writeFixture(dataRoot, { files = 24, overlap = false } = {}) {
  const list = []
  for (let i = 0; i < files; i++) {
    const rel = "configs/tool" + i + "/settings.json"
    mkdirSync(path.join(dataRoot, path.dirname(rel)), { recursive: true })
    writeFileSync(path.join(dataRoot, rel), JSON.stringify({ tool: i, cache: "{{HOME_FS}}/.tool" + i + "/cache" }) + "\n")
    list.push({ repo: rel, live: "{HOME}/.tool" + i + "/settings.json", rewritePaths: true })
  }
  if (overlap) for (const n of ["a", "b"]) {
    const rel = "configs/shared/" + n + ".json"
    mkdirSync(path.join(dataRoot, "configs/shared"), { recursive: true })
    writeFileSync(path.join(dataRoot, rel), JSON.stringify({ from: n }) + "\n")
    list.push({ repo: rel, live: "{HOME}/.shared/settings.json" })
  }
  writeFileSync(path.join(dataRoot, "manifest.json"), JSON.stringify({ files: list, dirs: [], tools: [] }, null, 2) + "\n")
}

function timed(exe, args, env, cwd) {
  return new Promise((resolve) => {
    const start = process.hrtime.bigint()
    const child = spawn(exe, args, { env, cwd, stdio: ["ignore", "pipe", "pipe"], windowsHide: true })
    const out = []
    const err = []
    const timer = setTimeout(() => child.kill(), 300_000)
    child.stdout.on("data", (b) => out.push(b))
    child.stderr.on("data", (b) => err.push(b))
    child.on("error", (e) => err.push(Buffer.from(String(e.message))))
    child.on("close", (code) => {
      clearTimeout(timer)
      const stdout = Buffer.concat(out).toString("utf8")
      let json = null
      try { json = JSON.parse(stdout) } catch {}
      resolve({ ms: Number(process.hrtime.bigint() - start) / 1e6, exit: code, json, stderr: Buffer.concat(err).toString("utf8").slice(-500) })
    })
  })
}

async function journey({ agenv, root, jobs, cohort, files, overlap }) {
  const home = path.join(root, "home")
  const data = path.join(root, "data")
  const fresh = path.join(root, "fresh-profile")
  const cache = path.join(root, "native-cache")
  for (const d of [home, data, fresh, path.join(root, "state")]) rmSync(d, { recursive: true, force: true })
  if (cohort === "cold") rmSync(cache, { recursive: true, force: true })
  mkdirSync(home, { recursive: true })
  cpSync(path.join(root, "fixture"), data, { recursive: true })
  const env = { ...process.env, HOME: home, USERPROFILE: home, AGENV_STATE_ROOT: path.join(root, "state"), AGENV_NATIVE_CACHE: cache }
  delete env.AGENV_DATA_ROOT
  if (process.platform === "win32") { env.APPDATA = path.join(home, "AppData", "Roaming"); env.LOCALAPPDATA = path.join(home, "AppData", "Local") }
  else env.XDG_CONFIG_HOME = path.join(home, ".config")
  const phases = {}
  const step = async (name, args, expect) => {
    const r = await timed(agenv, args, env, root)
    phases[name] = { ms: Math.round(r.ms * 10) / 10, exit: r.exit, expect }
    if (r.exit !== expect) phases[name].stderr = r.stderr
    return r.json
  }
  const info = await step("start", ["--native-info"], 0)
  await step("init", ["init", "--data-root", fresh, "--json"], 0)
  await step("doctor", ["doctor", "--data-root", data, "--json"], undefined)
  const plan = await step("load-plan", ["load", "--data-root", data, "--json"], 3)
  // Consent is the person's step; unattended it costs nothing, and it is counted as an intervention.
  phases.consent = { ms: 0 }
  // Two entries writing one file: the second sees the file changed since the plan and stops as a
  // conflict (exit 4), and the next load still plans it (exit 3), whatever --jobs is.
  const loaded = await step("load-apply", ["load", "--data-root", data, "--approve", plan?.plan?.digest ?? "none", "--jobs", String(jobs), "--json"], overlap ? 4 : 0)
  const noop = await step("noop", ["load", "--data-root", data, "--json"], overlap ? 3 : 0)
  writeFileSync(path.join(home, ".tool0", "settings.json"), JSON.stringify({ tool: 0, edited: true }) + "\n")
  const preview = await step("save-preview", ["save", "--data-root", data, "--json"], 3)
  const saved = await step("save-apply", ["save", "--data-root", data, "--approve", preview?.preview?.digest ?? "none", "--json"], 0)
  phases.auth = { ms: 0 }
  const results = {
    planDigest: plan?.plan?.digest ?? null,
    loadResults: (loaded?.results ?? []).map((r) => [r.actionId, r.status]).sort(),
    noopActions: noop?.plan?.actions?.length ?? null,
    previewDigest: preview?.preview?.digest ?? null,
    written: [...(saved?.written ?? [])].sort(),
    home: treeDigest(home),
    data: treeDigest(data),
  }
  const totalMs = Math.round(Object.values(phases).reduce((s, p) => s + p.ms, 0) * 10) / 10
  return { cohort, jobs, overlap, phases, totalMs, interventions: 2, downloadBytes: 0, extracted: info?.extracted ?? null, results, outcome: sha256(JSON.stringify(results)) }
}

export async function runBenchmark({ agenv, root, jobs, cohorts, runs, files = 24, overlap = false, onRun = () => {} }) {
  rmSync(path.join(root, "fixture"), { recursive: true, force: true })
  writeFixture(path.join(root, "fixture"), { files, overlap })
  const all = []
  const primed = []
  for (const cohort of cohorts) {
    // A warm cohort starts from an extracted payload; one unmeasured launch extracts it when needed.
    if (cohort === "warm") { const p = await timed(agenv, ["--native-info"], { ...process.env, AGENV_NATIVE_CACHE: path.join(root, "native-cache") }, root); primed.push({ exit: p.exit, extracted: p.json?.extracted ?? null }) }
    for (let i = 0; i < runs; i++) {
      const r = await journey({ agenv, root, jobs, cohort, files, overlap })
      all.push(r)
      onRun(r, i)
    }
  }
  const report = {
    schema: SCHEMA,
    method: "every run resets the same paths under the root and runs one journey; cold empties the native extraction cache first, warm is preceded by one unmeasured launch that extracts it if absent; times are wall-clock per process from spawn to exit; compare serial and parallel reports only from the same root",
    primed,
    platform: process.platform,
    release: os.release(),
    arch: process.arch,
    cpus: os.cpus().length,
    memoryBytes: os.totalmem(),
    agenv: { path: agenv, sha256: sha256(readFileSync(agenv)) },
    jobs,
    files,
    overlap,
    cohorts,
    runsPerCohort: runs,
    runs: all,
    stats: summarize(all),
  }
  report.problems = validate(report)
  return report
}

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [mode, ...rest] = process.argv.slice(2)
  if (mode === "compare") {
    if (rest.length < 2 || rest.length % 2) { process.stderr.write("compare takes serial and parallel reports in pairs\n"); process.exit(2) }
    const reports = rest.map((f) => JSON.parse(readFileSync(f, "utf8")))
    const pairs = []
    for (let i = 0; i < reports.length; i += 2) pairs.push([reports[i], reports[i + 1]])
    const invalid = reports.flatMap((r, i) => validate(r).map((p) => rest[i] + ": " + p))
    const d = decide(pairs)
    const table = pairs.flatMap(([a, b]) => Object.keys(a.stats).map((c) => ({ platform: a.platform, cohort: c, serial: a.stats[c].total, parallel: b.stats[c]?.total })))
    process.stdout.write(JSON.stringify({ ...d, adopt: d.adopt && !invalid.length, defaultJobs: d.adopt && !invalid.length ? 4 : 1, invalid, table }, null, 2) + "\n")
    process.exitCode = invalid.length ? 1 : 0
  } else if (mode === "run") {
    const { values } = parseArgs({ args: rest, options: { agenv: { type: "string" }, root: { type: "string" }, jobs: { type: "string" }, cohort: { type: "string" }, runs: { type: "string" }, files: { type: "string" }, overlap: { type: "boolean" }, out: { type: "string" } }, strict: true })
    if (!values.agenv || !values.root || !values.out || !["1", "4"].includes(values.jobs ?? "")) { process.stderr.write("run needs --agenv, --root, --out and --jobs 1 or 4\n"); process.exit(2) }
    const cohorts = !values.cohort || values.cohort === "all" ? ["cold", "warm"] : [values.cohort]
    const root = path.resolve(values.root)
    mkdirSync(root, { recursive: true })
    const report = await runBenchmark({ agenv: path.resolve(values.agenv), root, jobs: Number(values.jobs), cohorts, runs: Number(values.runs ?? 30), files: Number(values.files ?? 24), overlap: Boolean(values.overlap), onRun: (r, i) => process.stderr.write(r.cohort + " " + (i + 1) + " " + r.totalMs + " ms\n") })
    writeFileSync(path.resolve(values.out), JSON.stringify(report, null, 2) + "\n")
    process.stdout.write(JSON.stringify({ out: path.resolve(values.out), problems: report.problems, stats: Object.fromEntries(Object.entries(report.stats).map(([c, s]) => [c, s.total])) }) + "\n")
    process.exitCode = report.problems.length ? 1 : 0
  } else { process.stderr.write("usage: benchmark.mjs run ... | compare ...\n"); process.exit(2) }
}
