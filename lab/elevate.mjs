// Runs one lab PowerShell script with administrator rights in a hidden window and returns the
// JSON it wrote. Every value travels in a JSON file, so the elevated command line carries only
// paths and nothing needs shell quoting beyond them.
import { execFileSync, spawn } from "node:child_process"
import { randomUUID } from "node:crypto"
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import path from "node:path"
import { labRoot } from "./registry.mjs"

let elevatedCache = null
export function isElevated() {
  if (elevatedCache !== null) return elevatedCache
  try {
    execFileSync("net", ["session"], { windowsHide: true, stdio: "ignore" })
    elevatedCache = true
  } catch {
    elevatedCache = false
  }
  return elevatedCache
}

const quote = (s) => "'" + String(s).replaceAll("'", "''") + "'"

function request(script, input) {
  const dir = path.join(labRoot(), "calls")
  mkdirSync(dir, { recursive: true })
  const id = randomUUID()
  const inFile = path.join(dir, id + ".in.json")
  const outFile = path.join(dir, id + ".out.json")
  writeFileSync(inFile, JSON.stringify(input))
  const args = ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", script, "-InFile", inFile, "-OutFile", outFile]
  return { id, inFile, outFile, args }
}

// Starts a long elevated call that outlives this process (provisioning) and returns the files to
// poll; pollElevated reads its result once the script has written one. The launcher is waited
// for: it returns as soon as Windows has started the elevated process, which no job object of
// ours owns, while a launcher left running is killed with the caller's process tree.
export function startElevated(script, input) {
  const { id, inFile, outFile, args } = request(script, input)
  const launcher = "$p = Start-Process pwsh -Verb RunAs -WindowStyle Hidden -PassThru -ArgumentList @(" + args.map(quote).join(",") + "); $p.Id"
  const pid = execFileSync("pwsh", ["-NoProfile", "-NonInteractive", "-Command", launcher], { windowsHide: true, encoding: "utf8", timeout: 60_000 }).trim()
  return { jobId: id, pid: Number(pid), inFile, outFile, startedAt: new Date().toISOString() }
}

export function pollElevated(job) {
  if (!existsSync(job.outFile)) return { done: false }
  const out = JSON.parse(readFileSync(job.outFile, "utf8").replace(/^\uFEFF/, ""))
  return { done: true, ...out }
}

export function runElevated(script, input, { timeoutMs = 85_000 } = {}) {
  const { inFile, outFile, args } = request(script, input)
  const outer = isElevated()
    ? ["pwsh", args]
    : ["pwsh", ["-NoProfile", "-NonInteractive", "-Command", "$p = Start-Process pwsh -Verb RunAs -WindowStyle Hidden -Wait -PassThru -ArgumentList @(" + args.map(quote).join(",") + "); exit $p.ExitCode"]]
  return new Promise((resolve, reject) => {
    const child = spawn(outer[0], outer[1], { windowsHide: true, stdio: "ignore" })
    const timer = setTimeout(() => { child.kill(); reject(new Error("elevated call exceeded " + timeoutMs + " ms")) }, timeoutMs)
    child.on("error", (e) => { clearTimeout(timer); reject(e) })
    child.on("close", (code) => {
      clearTimeout(timer)
      try {
        if (!existsSync(outFile)) return reject(new Error("elevated call exited " + code + " without a result"))
        const out = JSON.parse(readFileSync(outFile, "utf8").replace(/^\uFEFF/, ""))
        if (out.error) return reject(Object.assign(new Error(out.error), { result: out }))
        resolve(out)
      } finally {
        rmSync(inFile, { force: true })
        rmSync(outFile, { force: true })
      }
    })
  })
}
