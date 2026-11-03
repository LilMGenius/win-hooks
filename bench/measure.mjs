#!/usr/bin/env node
// Task 41's measurements on one machine: the Node single-executable engine against a Rust binary
// doing the same launch check (bench/native-floor), and an Electron window against a Tauri v2
// window, each loading the address of a running agenv ui. Every figure is sampled --runs times.
//   node bench/measure.mjs --agenv <exe> --payload <payload.json> --floor <exe> --electron <dir> --tauri <exe> --runs 10 --out <report.json>
// Sizes are bytes on disk (a directory counts every file); memory is the resident set of the
// process and every descendant (Windows WorkingSetSize, Linux RSS) after the stated idle time.
import { spawn, spawnSync } from "node:child_process"
import { createHash } from "node:crypto"
import { existsSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs"
import os from "node:os"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { parseArgs } from "node:util"

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const sha256 = (f) => createHash("sha256").update(readFileSync(f)).digest("hex")
const rank = (v, p) => v[Math.min(v.length - 1, Math.ceil(p * v.length) - 1)]
export const stat = (values) => { const v = [...values].sort((a, b) => a - b); return { n: v.length, median: rank(v, 0.5), p95: rank(v, 0.95), min: v[0], max: v.at(-1), samples: values } }

export function bytesOf(p) {
  const s = statSync(p)
  if (!s.isDirectory()) return s.size
  return readdirSync(p, { withFileTypes: true }).reduce((sum, e) => sum + (e.isSymbolicLink() ? 0 : bytesOf(path.join(p, e.name))), 0)
}

function processTable() {
  if (process.platform === "win32") {
    const r = spawnSync(path.join(process.env.SystemRoot ?? "C:\\Windows", "System32", "WindowsPowerShell", "v1.0", "powershell.exe"), ["-NoProfile", "-Command", "Get-CimInstance Win32_Process | ForEach-Object { '' + $_.ProcessId + ' ' + $_.ParentProcessId + ' ' + $_.WorkingSetSize }"], { encoding: "utf8", windowsHide: true })
    return r.stdout.trim().split(/\r?\n/).map((l) => l.trim().split(/\s+/).map(Number)).map(([pid, ppid, bytes]) => ({ pid, ppid, bytes }))
  }
  const r = spawnSync("ps", ["-eo", "pid=,ppid=,rss="], { encoding: "utf8" })
  return r.stdout.trim().split("\n").map((l) => l.trim().split(/\s+/).map(Number)).map(([pid, ppid, kb]) => ({ pid, ppid, bytes: kb * 1024 }))
}

export function treeBytes(rootPid, table = processTable()) {
  const seen = new Set([rootPid])
  let grew = true
  while (grew) { grew = false; for (const p of table) if (!seen.has(p.pid) && seen.has(p.ppid)) { seen.add(p.pid); grew = true } }
  return table.filter((p) => seen.has(p.pid)).reduce((s, p) => s + p.bytes, 0)
}

function killTree(child) {
  if (child.exitCode !== null) return
  if (process.platform === "win32") spawnSync(path.join(process.env.SystemRoot ?? "C:\\Windows", "System32", "taskkill.exe"), ["/PID", String(child.pid), "/T", "/F"], { stdio: "ignore", windowsHide: true })
  else { try { process.kill(-child.pid, "SIGKILL") } catch { child.kill("SIGKILL") } }
}

// Starts exe and resolves when a stdout line matches; the time is wall clock from spawn.
function launch(exe, args, { env, match = /./, timeoutMs = 120_000 } = {}) {
  return new Promise((resolve) => {
    const start = process.hrtime.bigint()
    const child = spawn(exe, args, { env, stdio: ["ignore", "pipe", "pipe"], windowsHide: true, detached: process.platform !== "win32" })
    let out = ""
    const done = (v) => { clearTimeout(timer); resolve({ child, ms: Number(process.hrtime.bigint() - start) / 1e6, out, ...v }) }
    const timer = setTimeout(() => done({ timedOut: true }), timeoutMs)
    child.stdout.on("data", (b) => { out += b; const m = out.match(match); if (m) done({ match: m }) })
    child.stderr.on("data", (b) => { out += b })
    child.on("close", (code) => done({ exit: code }))
  })
}

const once = async (exe, args, env) => { const r = await launch(exe, args, { env, match: /\}\s*$/ }); await new Promise((res) => (r.child.exitCode !== null ? res() : r.child.once("close", res))); return r }

export async function measure({ agenv, payload, floor, electron, tauri, runs, idleMs = 10_000 }) {
  const scratch = mkdtempSync(path.join(os.tmpdir(), "agenv-measure-"))
  const cache = path.join(scratch, "cache")
  const env = { ...process.env, AGENV_NATIVE_CACHE: cache, AGENV_STATE_ROOT: path.join(scratch, "state") }
  const report = { schema: "agenv-architecture-measure/1", platform: process.platform, release: os.release(), arch: process.arch, cpus: os.cpus().length, memoryBytes: os.totalmem(), runs, idleMs, artifacts: {}, engine: {}, shell: {} }
  try {
    const coldSea = []
    const warmSea = []
    for (let i = 0; i < runs; i++) { rmSync(cache, { recursive: true, force: true }); coldSea.push((await once(agenv, ["--native-info"], env)).ms) }
    let root = null
    for (let i = 0; i < runs; i++) { const r = await once(agenv, ["--native-info"], env); warmSea.push(r.ms); root ??= JSON.parse(r.out).applicationRoot }
    const warmFloor = []
    for (let i = 0; i < runs; i++) { const r = await once(floor, ["--payload", payload, "--dir", root], env); if (!/"verified":true/.test(r.out)) throw new Error("floor did not verify: " + r.out); warmFloor.push(r.ms) }
    report.artifacts = { agenv: { bytes: bytesOf(agenv), sha256: sha256(agenv) }, extractedPayload: { bytes: bytesOf(root) }, floor: { bytes: bytesOf(floor), sha256: sha256(floor) } }
    report.engine.sea = { coldStartMs: stat(coldSea), warmStartMs: stat(warmSea) }
    report.engine.floor = { warmStartMs: stat(warmFloor) }
    const idle = async (exe, args, match, label) => {
      const samples = []
      for (let i = 0; i < Math.min(runs, 5); i++) {
        const r = await launch(exe, args, { env, match })
        if (!r.match) { killTree(r.child); throw new Error(label + " did not start: " + r.out.slice(-300)) }
        await sleep(idleMs)
        samples.push(treeBytes(r.child.pid))
        killTree(r.child)
        await sleep(500)
      }
      return stat(samples)
    }
    report.engine.sea.idleBytes = await idle(agenv, ["ui", "--no-open"], /running at http/, "agenv ui")
    report.engine.floor.idleBytes = await idle(floor, ["--payload", payload, "--dir", root, "--hold"], /"verified":true/, "floor")

    const ui = await launch(agenv, ["ui", "--no-open"], { env, match: /running at (http:\/\/127\.0\.0\.1:\d+\/#token=[A-Za-z0-9_-]+)/ })
    if (!ui.match) throw new Error("agenv ui did not start: " + ui.out.slice(-300))
    const url = ui.match[1]
    try {
      const shells = { electron: electron && { exe: path.join(electron, process.platform === "win32" ? "electron.exe" : "electron"), args: (u) => [path.join(electron, "resources", "app"), u], size: electron }, tauri: tauri && { exe: tauri, args: (u) => [u], size: tauri } }
      for (const [name, s] of Object.entries(shells)) {
        if (!s) continue
        const starts = []
        const mem = []
        for (let i = 0; i < runs; i++) {
          const r = await launch(s.exe, s.args(url), { env, match: /"ready":true/ })
          if (!r.match) { killTree(r.child); throw new Error(name + " did not load the page: " + r.out.slice(-300)) }
          starts.push(r.ms)
          if (i < 5) { await sleep(idleMs); mem.push(treeBytes(r.child.pid)) }
          killTree(r.child)
          await sleep(1000)
        }
        report.artifacts[name] = { bytes: bytesOf(s.size) }
        report.shell[name] = { startToPageMs: stat(starts), idleBytes: stat(mem) }
      }
    } finally { killTree(ui.child) }
    return report
  } finally { rmSync(scratch, { recursive: true, force: true, maxRetries: 3 }) }
}

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const { values } = parseArgs({ options: { agenv: { type: "string" }, payload: { type: "string" }, floor: { type: "string" }, electron: { type: "string" }, tauri: { type: "string" }, runs: { type: "string" }, idle: { type: "string" }, out: { type: "string" } }, strict: true })
  for (const k of ["agenv", "payload", "floor", "out"]) if (!values[k]) { process.stderr.write("--" + k + " is required\n"); process.exit(2) }
  const r = await measure({ agenv: path.resolve(values.agenv), payload: path.resolve(values.payload), floor: path.resolve(values.floor), electron: values.electron && path.resolve(values.electron), tauri: values.tauri && path.resolve(values.tauri), runs: Number(values.runs ?? 10), idleMs: Number(values.idle ?? 10_000) })
  writeFileSync(path.resolve(values.out), JSON.stringify(r, null, 2) + "\n")
  const brief = (s) => s && { median: s.median, p95: s.p95 }
  process.stdout.write(JSON.stringify({ out: values.out, artifacts: Object.fromEntries(Object.entries(r.artifacts).map(([k, v]) => [k, v.bytes])), engine: { seaCold: brief(r.engine.sea.coldStartMs), seaWarm: brief(r.engine.sea.warmStartMs), floorWarm: brief(r.engine.floor.warmStartMs), seaIdle: brief(r.engine.sea.idleBytes), floorIdle: brief(r.engine.floor.idleBytes) }, shell: Object.fromEntries(Object.entries(r.shell).map(([k, v]) => [k, { start: brief(v.startToPageMs), idle: brief(v.idleBytes) }])) }, null, 2) + "\n")
}
