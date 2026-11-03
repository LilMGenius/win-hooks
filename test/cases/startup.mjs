// Task 15. A registered agenv- entry starts the version its pointer names; an upgrade changes
// only the next launch; a pointer left on a removed version is repointed; stopping ends exactly
// the processes the entry started, leaves another session of the same program running and reports
// a conflict; and stop, reinstall and removal leave no process and no registration behind while an
// unrelated entry stays byte-identical. Tier F runs the shim and the process accounting locally
// without registering anything (on a disposable CI runner it also registers and parses the entry);
// the live run does the whole cycle through Task Scheduler or the systemd user manager in a guest.
import { spawn } from "node:child_process"
import { randomUUID } from "node:crypto"
import { mkdirSync, readFileSync, writeFileSync } from "node:fs"
import path from "node:path"
import { classifyStop, commands, definition, killCommand, layout, ownedName, ownedProcesses, parseProcessList, processListCommand, reconcileVersion, shimText } from "../../src/platform/startup.mjs"
import { guestRun, pickGuest, restoreGuest } from "../helpers/lab.mjs"

export const name = "startup"
export const tier = "F"

function appText(platform, version, log, stay) {
  if (platform === "win32") return ["@echo off", "echo " + version + '>>"' + log + '"', stay ? "ping -n 600 127.0.0.1 >nul" : "", ""].join("\r\n")
  return ["#!/bin/sh", "echo " + version + " >> '" + log + "'", stay ? "sleep 600" : "", ""].join("\n")
}

// The files a case writes: two installed versions, the pointer, the shim and the definition.
function files(platform, l, name, { stay, user }) {
  const sep = platform === "win32" ? "\\" : "/"
  const log = l.root + sep + "run.log"
  const out = [
    { file: l.versionsDir + sep + "1.0.0" + sep + l.executable, bytes: Buffer.from(appText(platform, "1.0.0", log, stay)), mode: 0o755 },
    { file: l.versionsDir + sep + "2.0.0" + sep + l.executable, bytes: Buffer.from(appText(platform, "2.0.0", log, stay)), mode: 0o755 },
    { file: l.pointer, bytes: Buffer.from("1.0.0" + (platform === "win32" ? "\r\n" : "\n")) },
    { file: l.shim, bytes: Buffer.from(shimText(platform, l, name)), mode: 0o755 },
    { file: l.definitionFile, bytes: definition(platform, { name, shim: l.shim, user }).bytes },
  ]
  return { log, list: out }
}

function lastVersion(text) {
  const lines = String(text ?? "").trim().split(/\r?\n/).filter(Boolean)
  return lines.at(-1)?.trim() ?? null
}

// ---- tier F: local, nothing registered ----

function localRoot(ctx) {
  return ctx.tmp("startup")
}

async function runShim(ctx, platform, l) {
  if (platform === "win32") return ctx.run(process.env.ComSpec ?? "C:\\Windows\\System32\\cmd.exe", ["/d", "/c", l.shim], { expectExit: "any" })
  return ctx.run("/bin/sh", [l.shim], { expectExit: "any" })
}

async function listLocal(ctx, platform) {
  const argv = processListCommand(platform)
  const r = await ctx.run(argv[0], argv.slice(1), { inheritHome: true })
  return parseProcessList(platform, r.stdout.toString())
}

function startDetached(platform, argv) {
  const child = spawn(argv[0], argv.slice(1), { detached: true, stdio: "ignore", windowsHide: true })
  child.unref()
  return child.pid
}

const wait = (ms) => new Promise((r) => setTimeout(r, ms))

async function stopLocal(ctx, platform, name, l) {
  let procs = await listLocal(ctx, platform)
  const before = ownedProcesses(procs, { name, versionsDir: l.versionsDir })
  if (before.owned.length) {
    const k = killCommand(platform, before.owned)
    await ctx.run(k[0], k.slice(1), { expectExit: "any" })
    await wait(500)
  }
  procs = await listLocal(ctx, platform)
  const after = ownedProcesses(procs, { name, versionsDir: l.versionsDir })
  return { before, after, verdict: classifyStop({ ownedAfter: after.owned, external: after.external }) }
}

async function localCycle(ctx, { plantStale = false, plantNaiveStop = false } = {}) {
  const platform = process.platform
  const root = localRoot(ctx)
  const id = "qa-" + randomUUID().slice(0, 8)
  const name = ownedName(id)
  const l = layout({ root, name, platform })
  const { log, list } = files(platform, l, name, { stay: false })
  for (const f of list) { mkdirSync(path.dirname(f.file), { recursive: true }); writeFileSync(f.file, f.bytes, { mode: f.mode }) }

  await runShim(ctx, platform, l)
  ctx.check("first-launch-runs-pointer-version", lastVersion(readFileSync(log, "utf8")) === "1.0.0", null)
  writeFileSync(l.pointer, "2.0.0\n")
  await runShim(ctx, platform, l)
  ctx.check("next-launch-follows-upgrade", lastVersion(readFileSync(log, "utf8")) === "2.0.0", null)

  writeFileSync(l.pointer, "3.0.0\n")
  if (!plantStale) {
    const r = reconcileVersion({ current: "3.0.0", versions: [{ version: "1.0.0", executable: true }, { version: "2.0.0", executable: true }] })
    writeFileSync(l.pointer, r.current + "\n")
  }
  const stale = await runShim(ctx, platform, l)
  ctx.check("stale-pointer-repointed", stale.record.exit === 0 && lastVersion(readFileSync(log, "utf8")) === "2.0.0", { exit: stale.record.exit })

  // Running processes: one started through the shim (owned) and one session started directly.
  const stayL = layout({ root: ctx.tmp("stay"), name, platform })
  const stay = files(platform, stayL, name, { stay: true })
  for (const f of stay.list) { mkdirSync(path.dirname(f.file), { recursive: true }); writeFileSync(f.file, f.bytes, { mode: f.mode }) }
  const shell = platform === "win32" ? [process.env.ComSpec ?? "C:\\Windows\\System32\\cmd.exe", "/d", "/c"] : ["/bin/sh"]
  startDetached(platform, [...shell, stayL.shim])
  const externalPid = startDetached(platform, [...shell, stayL.versionsDir + (platform === "win32" ? "\\1.0.0\\" : "/1.0.0/") + stayL.executable])
  await wait(1500)
  let result
  if (plantNaiveStop) {
    // The planted defect: stop everything that runs from the versions directory.
    const procs = await listLocal(ctx, platform)
    const all = procs.filter((p) => String(p.args).toLowerCase().includes(stayL.versionsDir.toLowerCase())).map((p) => p.pid)
    const k = killCommand(platform, all)
    await ctx.run(k[0], k.slice(1), { expectExit: "any" })
    await wait(500)
    const after = ownedProcesses(await listLocal(ctx, platform), { name, versionsDir: stayL.versionsDir })
    result = { before: null, after, verdict: classifyStop({ ownedAfter: after.owned, external: after.external }) }
  } else {
    result = await stopLocal(ctx, platform, name, stayL)
  }
  ctx.check("stop-found-owned-tree", plantNaiveStop || result.before.owned.length >= 1, result.before)
  ctx.check("external-session-survives-as-conflict", result.verdict.status === "conflict" && result.after.external.length >= 1, result.verdict)
  const cleanup = ownedProcesses(await listLocal(ctx, platform), { name, versionsDir: stayL.versionsDir })
  const rest = [...cleanup.owned, ...cleanup.external, externalPid].filter(Boolean)
  const k = killCommand(platform, rest)
  await ctx.run(k[0], k.slice(1), { expectExit: "any" })
  return { platform, name, l }
}

// On a disposable CI runner the generated definition is handed to the real service manager.
async function ciRegistration(ctx, platform, name, l) {
  if (process.env.GITHUB_ACTIONS !== "true") return ctx.notRun("manager-parses-definition", "registers with the machine's service manager; runs only on a disposable CI runner or with --live in a guest")
  if (platform === "win32") {
    const c = commands(platform, { name, file: l.definitionFile })
    const reg = await ctx.run(c.register[0], c.register.slice(1), { expectExit: "any", inheritHome: true })
    const q = await ctx.run(c.query[0], c.query.slice(1), { expectExit: "any", inheritHome: true })
    const del = await ctx.run(c.unregister[0], c.unregister.slice(1), { expectExit: "any", inheritHome: true })
    const gone = await ctx.run(c.query[0], c.query.slice(1), { expectExit: "any", inheritHome: true })
    return ctx.check("manager-parses-definition", reg.record.exit === 0 && q.record.exit === 0 && /agenv-/.test(q.stdout.toString("utf16le") + q.stdout.toString()) && del.record.exit === 0 && gone.record.exit !== 0, { register: reg.record.exit, query: q.record.exit, removed: gone.record.exit !== 0 })
  }
  if (platform === "linux") {
    const v = await ctx.run("systemd-analyze", ["verify", l.definitionFile], { expectExit: "any", inheritHome: true })
    return ctx.check("manager-parses-definition", v.record.exit === 0, { exit: v.record.exit, stderr: v.stderr.toString().slice(0, 300) })
  }
  const lint = await ctx.run("/usr/bin/plutil", ["-lint", l.definitionFile], { expectExit: "any", inheritHome: true })
  return ctx.check("manager-parses-definition", lint.record.exit === 0, { exit: lint.record.exit })
}

export async function happy(ctx) {
  const { platform, name, l } = await localCycle(ctx)
  ctx.check("unprefixed-name-refused", (() => { try { definition(platform, { name: "UnrelatedTask", shim: l.shim }); return false } catch { return true } })(), null)
  await ciRegistration(ctx, platform, name, l)
}

export async function failure(ctx) {
  await localCycle(ctx, { plantStale: true, plantNaiveStop: true })
  ctx.expectFail(["stale-pointer-repointed", "external-session-survives-as-conflict"])
}

// ---- tier G: a clean guest, through its real service manager ----

const POWERSHELL = "C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe"
const ps = (text) => [POWERSHELL, "-NoProfile", "-NonInteractive", "-EncodedCommand", Buffer.from(text, "utf16le").toString("base64")]

function guestWrite(platform, file, bytes, mode) {
  const b64 = Buffer.from(bytes).toString("base64")
  if (platform === "win32") return ps("New-Item -ItemType Directory -Force -Path (Split-Path -Parent '" + file + "') | Out-Null; [IO.File]::WriteAllBytes('" + file + "', [Convert]::FromBase64String('" + b64 + "')); 'ok'")
  return ["/bin/sh", "-c", "mkdir -p \"$(dirname '" + file + "')\" && printf %s " + b64 + " | base64 -d > '" + file + "'" + (mode ? " && chmod " + mode.toString(8) + " '" + file + "'" : "") + " && echo ok"]
}

function guestWaitLog(platform, log, version) {
  if (platform === "win32") return ps("$d=(Get-Date).AddSeconds(40); while ((Get-Date) -lt $d) { if ((Test-Path '" + log + "') -and ((Get-Content '" + log + "' | Select-Object -Last 1).Trim() -eq '" + version + "')) { 'seen'; exit 0 }; Start-Sleep -Milliseconds 500 }; 'missing'")
  return ["/bin/sh", "-c", "i=0; while [ $i -lt 80 ]; do [ -f '" + log + "' ] && [ \"$(tail -n1 '" + log + "')\" = '" + version + "' ] && { echo seen; exit 0; }; sleep 0.5; i=$((i+1)); done; echo missing"]
}

async function guestProcs(ctx, guest, platform, name, l) {
  const r = await guestRun(ctx, guest, processListCommand(platform))
  return ownedProcesses(parseProcessList(platform, r?.stdout ?? ""), { name, versionsDir: l.versionsDir })
}

async function guestStop(ctx, guest, platform, name, l, c) {
  await guestRun(ctx, guest, c.stop)
  await guestRun(ctx, guest, platform === "win32" ? ps("Start-Sleep -Seconds 2; 'ok'") : ["sleep", "2"])
  const before = await guestProcs(ctx, guest, platform, name, l)
  if (before.owned.length) await guestRun(ctx, guest, killCommand(platform, before.owned))
  const after = await guestProcs(ctx, guest, platform, name, l)
  return { before, after, verdict: classifyStop({ ownedAfter: after.owned, external: after.external }) }
}

export async function live(ctx, target) {
  const guest = pickGuest(target.guest)
  if (!guest) return ctx.inconclusive("no registered guest named " + target.guest)
  const platform = guest.os === "windows" ? "win32" : "linux"
  if (!(await restoreGuest(ctx, guest))) return
  const id = "qa-" + randomUUID().slice(0, 8)
  const name = ownedName(id)
  const control = "qa-control-" + id.slice(3)
  const root = platform === "win32" ? "C:\\agenv-startup-" + id : "/var/tmp/agenv-startup-" + id
  const l = layout({ root, name, platform })
  const user = platform === "win32" ? guest.computerName ?? null : null
  const { log, list } = files(platform, l, name, { stay: true, user: platform === "win32" ? "AGENV-WIN11-EVA\\agenv" : undefined })
  for (const f of list) await guestRun(ctx, guest, guestWrite(platform, f.file, f.bytes, f.mode))
  const c = commands(platform, { name, file: l.definitionFile })

  // An unrelated entry the run must not touch, which also runs a separate session of version 1.
  const v1 = l.versionsDir + (platform === "win32" ? "\\1.0.0\\" : "/1.0.0/") + l.executable
  // Stable fields only: a transient unit's ExecStart also reports its live status.
  const controlQuery = platform === "win32" ? ["C:\\Windows\\System32\\schtasks.exe", "/Query", "/TN", control, "/XML"] : ["systemctl", "--user", "show", control + ".service", "-p", "ActiveState", "-p", "MainPID", "-p", "InvocationID"]
  if (platform === "win32") {
    await guestRun(ctx, guest, ["C:\\Windows\\System32\\schtasks.exe", "/Create", "/TN", control, "/TR", "C:\\Windows\\System32\\cmd.exe /d /c " + v1, "/SC", "ONCE", "/ST", "23:59", "/IT", "/F"])
  }
  const reg = await guestRun(ctx, guest, c.register)
  const q = await guestRun(ctx, guest, c.query)
  ctx.check("manager-parses-definition", reg?.exit === 0 && q?.exit === 0 && String(q?.stdout).includes(name), { register: reg?.exit, stderr: String(reg?.stderr ?? "").slice(0, 300) })

  await guestRun(ctx, guest, c.start)
  const first = await guestRun(ctx, guest, guestWaitLog(platform, log, "1.0.0"))
  ctx.check("entry-launches-pointer-version", first?.stdout?.trim() === "seen", null)

  if (platform === "win32") await guestRun(ctx, guest, ["C:\\Windows\\System32\\schtasks.exe", "/Run", "/TN", control])
  else await guestRun(ctx, guest, ["systemd-run", "--user", "--unit", control, "--quiet", "/bin/sh", v1])
  const controlBefore = await guestRun(ctx, guest, controlQuery)

  // Upgrade lands on a version that was removed; reconciliation repoints to the newest that exists.
  await guestRun(ctx, guest, guestWrite(platform, l.pointer, Buffer.from("3.0.0\n")))
  const repoint = reconcileVersion({ current: "3.0.0", versions: [{ version: "1.0.0", executable: true }, { version: "2.0.0", executable: true }] })
  await guestRun(ctx, guest, guestWrite(platform, l.pointer, Buffer.from(repoint.current + "\n")))
  const running = await guestProcs(ctx, guest, platform, name, l)
  ctx.check("running-process-untouched-by-upgrade", running.owned.length >= 1, running)

  const stop1 = await guestStop(ctx, guest, platform, name, l, c)
  ctx.check("stop-ends-owned-tree", stop1.before.owned.length >= 0 && stop1.after.owned.length === 0, stop1)
  ctx.check("external-session-is-conflict", stop1.verdict.status === "conflict" && stop1.after.external.length >= 1, stop1.verdict)

  await guestRun(ctx, guest, c.start)
  const second = await guestRun(ctx, guest, guestWaitLog(platform, log, "2.0.0"))
  ctx.check("next-launch-runs-repointed-version", second?.stdout?.trim() === "seen", null)

  // Reinstall over the running entry, stop, then remove: nothing of the entry may remain.
  const rereg = await guestRun(ctx, guest, c.register)
  const stop2 = await guestStop(ctx, guest, platform, name, l, c)
  const unreg = await guestRun(ctx, guest, c.unregister)
  const gone = await guestRun(ctx, guest, c.query)
  const left = await guestProcs(ctx, guest, platform, name, l)
  ctx.check("reinstall-stop-remove-leaves-nothing", rereg?.exit === 0 && unreg?.exit === 0 && gone?.exit !== 0 && left.owned.length === 0 && stop2.after.owned.length === 0, { reregister: rereg?.exit, unregister: unreg?.exit, queryAfter: gone?.exit, owned: left.owned })

  const controlAfter = await guestRun(ctx, guest, controlQuery)
  ctx.check("unrelated-entry-untouched", controlBefore?.exit === 0 && controlAfter?.stdout === controlBefore?.stdout && left.external.length >= 1, { externalAlive: left.external.length })
}
