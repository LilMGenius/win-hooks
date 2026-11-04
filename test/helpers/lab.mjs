// Drives lab/lab.mjs from a case, so every guest step is a recorded command in the receipt.
import path from "node:path"
import { ROOT } from "./harness.mjs"
import { listGuests } from "../../lab/registry.mjs"

const LAB = path.join(ROOT, "lab", "lab.mjs")

export async function lab(ctx, args, opts = {}) {
  const r = await ctx.run(process.execPath, [LAB, ...args], { timeoutMs: 90_000, ...opts })
  let json = null
  try { json = JSON.parse(r.stdout.toString("utf8")) } catch {}
  return { ...r, json }
}

export function pickGuest(wanted, os) {
  const guests = listGuests().filter((g) => !g.scratch)
  if (wanted) return guests.find((g) => g.name === wanted) ?? null
  return guests.find((g) => !os || g.os === os) ?? null
}

// Restores the guest from its base snapshot and returns the record a tier-G receipt needs; the
// caller fills runStartedAt from its first guest command.
export async function restoreGuest(ctx, guest) {
  const probe = await lab(ctx, ["probe"])
  const restored = await lab(ctx, ["restore", "--name", guest.name])
  ctx.check("restored-from-base", restored.json?.ready === true && restored.json?.snapshotId === guest.snapshotId, { snapshotId: restored.json?.snapshotId, ready: restored.json?.ready })
  ctx.guest = {
    backend: guest.backend,
    guestName: guest.name,
    guestOs: guest.os,
    guestBuild: guest.guestBuild,
    snapshotId: restored.json?.snapshotId ?? null,
    snapshotName: restored.json?.snapshotName ?? null,
    restoreStartedAt: restored.json?.restoreStartedAt ?? null,
    restoredAt: restored.json?.restoredAt ?? null,
    readyAt: restored.json?.readyAt ?? null,
    runStartedAt: null,
    evaluation: guest.evaluation ?? null,
    selection: probe.json?.selection ?? null,
    hostEdition: probe.json?.facts?.edition ?? null,
    hostBuild: probe.json?.facts?.build ?? null,
  }
  return restored.json?.ready === true
}

// Runs one command in the guest; the first one stamps the receipt's run start and build.
// A command longer than lab's 80 s default names its own timeoutMs; one the watchdog ends comes
// back with exit null and timedOut true, never as a success.
export async function guestRun(ctx, guest, argv, { timeoutMs } = {}) {
  const limit = timeoutMs ? ["--timeout-ms", String(timeoutMs)] : []
  const r = await lab(ctx, ["run", "--name", guest.name, ...limit, "--", ...argv], timeoutMs ? { timeoutMs: timeoutMs + 60_000 } : {})
  if (ctx.guest && !ctx.guest.runStartedAt && r.json?.runStartedAt) {
    ctx.guest.runStartedAt = r.json.runStartedAt
    ctx.guest.guestBuild = r.json.build ?? ctx.guest.guestBuild
  }
  return r.json
}

// Argv for the guest that registers an interactive scheduled task (the signed-in desktop session
// PowerShell Direct lacks) running execute with argument. Task Scheduler's default settings refuse
// to start a task on battery and leave it Queued; Hyper-V passes the host's battery to the guest,
// so on a laptop host running unplugged every default task stalls. These tasks run on battery.
export function interactiveTaskArgv(name, execute, argument = "") {
  const q = (s) => "'" + String(s).replaceAll("'", "''") + "'"
  const script = "$s = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -MultipleInstances IgnoreNew -ExecutionTimeLimit ([TimeSpan]::Zero); $p = New-ScheduledTaskPrincipal -UserId $env:USERNAME -LogonType Interactive -RunLevel Limited; $a = New-ScheduledTaskAction -Execute " + q(execute) + (argument ? " -Argument " + q(argument) : "") + "; Register-ScheduledTask -TaskName " + q(name) + " -Action $a -Principal $p -Settings $s -Force | Out-Null; 'registered'"
  return ["C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe", "-NoProfile", "-NonInteractive", "-EncodedCommand", Buffer.from(script, "utf16le").toString("base64")]
}

