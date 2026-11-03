// Windows PATH: plan an update without reordering what is there, write it at the scope it
// belongs to, and verify a command from a process a fresh user launch would start. A child of
// this process inherits whatever PATH this process repaired for itself, so its success proves
// nothing about the next terminal or shortcut; classifyLaunch only accepts fresh-launch evidence.
import { execFileSync } from "node:child_process"
import { existsSync, readFileSync, realpathSync } from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"

export const SCRIPT = path.join(path.dirname(fileURLToPath(import.meta.url)), "windows-path.ps1")
const POWERSHELL = path.join(process.env.SystemRoot ?? "C:\\Windows", "System32", "WindowsPowerShell", "v1.0", "powershell.exe")

const key = (dir) => dir.trim().replace(/[\\/]+$/, "").toLowerCase()

// Prepends each missing entry once, keeps every present entry where it is, spelled as stored
// (an unexpanded %SystemRoot% stays unexpanded), and changes nothing when all are present.
export function planPath({ current = "", entries }) {
  const present = current.split(";").filter((e) => e.trim())
  const seen = new Set(present.map(key))
  const added = []
  for (const e of entries) {
    if (seen.has(key(e))) continue
    seen.add(key(e))
    added.push(e.replace(/[\\/]+$/, ""))
  }
  const value = added.length ? [...added, ...present].join(";") : current
  return { value, added, changed: added.length > 0 }
}

// fresh: matches from a fresh-launch resolution, in PATH order; inherited: matches from a child
// of the repairing process. Competing installations are reported, never removed.
export function classifyLaunch({ command, intendedDir, fresh, inherited = null }) {
  const inheritedOnly = !fresh && Boolean(inherited?.matches?.length)
  if (!fresh) return { command, status: "unverified", reason: "no fresh-launch evidence", inheritedOnly }
  if (fresh.logonType === "none") return { command, status: "unverified", reason: fresh.reason, inheritedOnly }
  const matches = fresh.matches ?? []
  if (!matches.length) return { command, status: "failed", reason: "a fresh launch does not find " + command, inheritedOnly }
  const at = matches.findIndex((m) => key(path.win32.dirname(m)) === key(intendedDir))
  if (at === 0) return { command, status: "satisfied", selected: matches[0], version: fresh.version ?? null, inheritedOnly }
  return {
    command,
    status: "conflict",
    reason: at === -1 ? "a fresh launch finds only other installations" : "an earlier PATH entry wins",
    selected: matches[0],
    competitors: at === -1 ? matches : matches.slice(0, at),
    intendedFound: at !== -1,
    inheritedOnly,
  }
}

// The script as one -EncodedCommand payload, so the same text runs in a guest.
export function encodedInvocation(params) {
  const args = Object.entries(params).map(([k, v]) => "-" + k + " '" + String(v).replaceAll("'", "''") + "'").join(" ")
  return Buffer.from("& {\n" + readFileSync(SCRIPT, "utf8") + "\n} " + args, "utf16le").toString("base64")
}

// stderr is captured: Windows PowerShell started with -EncodedCommand writes its progress there as
// CLIXML, and passed through to agenv's own stderr it made a Windows PowerShell caller that
// redirects stderr stop reading, so agenv blocked forever on its next write (measured 2026-11-03,
// a load on the clean Windows guest hung in WriteFile at the claude-code install).
export function runEncoded(encoded, timeoutMs = 90_000) {
  const out = execFileSync(POWERSHELL, ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-EncodedCommand", encoded], { windowsHide: true, encoding: "utf8", timeout: timeoutMs, stdio: ["ignore", "pipe", "pipe"] })
  return JSON.parse(out.trim())
}

const invoke = (params, timeoutMs) => runEncoded(encodedInvocation(params), timeoutMs)

export const readPath = () => invoke({ Mode: "read" })
export const writePath = (scope, value) => invoke({ Mode: "write", Scope: scope, Value: value })
export const freshLaunch = (command) => invoke({ Mode: "launch", Command: command })

// Adds entries to the user PATH when missing, then reports what a fresh launch selects.
export function ensureUserCommand({ command, dir: given }) {
  // The long form: where.exe and Explorer print the long profile folder name where its 8.3 alias was given.
  const dir = existsSync(given) ? realpathSync.native(given) : given
  const before = readPath()
  const plan = planPath({ current: before.user.value, entries: [dir] })
  if (plan.changed) writePath("User", plan.value)
  return { before, plan, ...classifyLaunch({ command, intendedDir: dir, fresh: freshLaunch(command) }) }
}
