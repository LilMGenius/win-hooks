// One driver interface for every validation-lab backend. A backend implements the six
// operations below and nothing outside lab/backends/ names a backend's own commands, so a host
// that gains a capability changes which rung the probe selects, never the callers.
import { hostname } from "node:os"

export const OPERATIONS = ["provision", "snapshot", "restore", "run", "collect", "discard"]

// The ladder, ordered by host capability. Each rung names the probe facts it needs.
export const LADDER = [
  { rung: "hyperv", needs: (f) => f.platform === "win32" && f.hyperV?.feature === "enabled" && f.hyperV?.service === "running" },
  { rung: "virtualbox", needs: (f) => f.platform === "win32" && f.virtualbox?.installed === true && f.whp === "enabled" },
  { rung: "emulation", needs: (f) => f.qemu?.installed === true },
]

// Picks the first rung the facts satisfy. When none fits on Windows, the second rung is reachable
// only through enabling the Windows Hypervisor Platform, which is a reboot the owner consents to
// once; consent "denied" lands on emulation and leaves the Windows clean-guest cell unverified.
export function selectRung(facts, { consent = "unasked" } = {}) {
  const hit = LADDER.find((r) => r.needs(facts))
  if (hit) {
    return {
      rung: hit.rung,
      quickRunner: hit.rung === "hyperv" && facts.sandbox?.feature === "enabled" && facts.sandbox?.exe === true ? "sandbox" : null,
      windowsCell: hit.rung === "emulation" ? "unverified" : "available",
      actions: [],
    }
  }
  if (facts.platform === "win32" && consent !== "denied") {
    return {
      rung: null,
      quickRunner: null,
      windowsCell: "pending-consent",
      actions: [{ status: "needs-consent", action: "enable-windows-hypervisor-platform", reboot: true, then: "install the VirtualBox base package (no Extension Pack) and re-probe" }],
    }
  }
  return {
    rung: "emulation",
    quickRunner: null,
    windowsCell: "unverified",
    reason: consent === "denied" ? "Windows Hypervisor Platform consent denied" : "no accelerated rung on this host",
    actions: facts.qemu?.installed ? [] : [{ status: "needs-consent", action: "install-qemu", reboot: false }],
  }
}

// The lab never targets the session it runs in: a name that resolves to this host, or any name
// the registry does not hold as a guest, is refused before a backend is touched.
export const HOST_ALIASES = ["localhost", "127.0.0.1", "::1", ".", "host", "self", "local"]

export function refuseHostTarget(name, { host = hostname(), user = process.env.USERNAME ?? process.env.USER } = {}) {
  const n = String(name ?? "").trim().toLowerCase()
  if (!n) return "no guest named"
  if (HOST_ALIASES.includes(n)) return "'" + name + "' names this host, not a guest"
  if (n === String(host).toLowerCase()) return "'" + name + "' is this host's own name"
  if (user && n === String(user).toLowerCase()) return "'" + name + "' is the operator's own account"
  return null
}

export async function loadBackend(rung) {
  const mod = await import("./backends/" + rung + ".mjs")
  for (const op of OPERATIONS) if (typeof mod[op] !== "function") throw new Error("backend " + rung + " lacks " + op)
  return mod
}

// How long one guest command may run before lab kills it and reports it timed out.
export const DEFAULT_RUN_TIMEOUT_MS = 80_000

export function parseTimeout(value) {
  if (value === undefined) return DEFAULT_RUN_TIMEOUT_MS
  const n = Number(value)
  if (!/^\d+$/.test(String(value)) || n < 1000 || n > 3_600_000) throw Object.assign(new Error("--timeout-ms takes whole milliseconds from 1000 to 3600000"), { exitCode: 2 })
  return n
}
