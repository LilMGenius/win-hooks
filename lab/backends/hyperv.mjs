// Hyper-V backend: the six driver operations, each one elevated call into hyperv.ps1. Provision
// takes minutes, so it starts detached and is finished by polling its result file.
import { randomBytes, randomUUID } from "node:crypto"
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { runElevated, startElevated } from "../elevate.mjs"
import { labRoot } from "../registry.mjs"

const SCRIPT = path.join(path.dirname(fileURLToPath(import.meta.url)), "hyperv.ps1")
export const backend = "hyperv"

function credentials(guest) {
  // A scratch guest has no disk and no account; only operations that enter a guest need one.
  if (!guest.credFile) return {}
  const c = JSON.parse(readFileSync(guest.credFile, "utf8"))
  return { user: c.user, password: c.password }
}

async function call(guest, op, extra = {}, opts) {
  const out = await runElevated(SCRIPT, { op, name: guest.name, ...credentials(guest), readySeconds: 70, ...extra }, opts)
  if (!out.ok) throw Object.assign(new Error(op + " failed: " + out.error), { result: out })
  return out.result
}

// Starts provisioning a Windows evaluation guest and returns the job to poll. The guest's local
// administrator password is random and stays in the lab root beside its disk.
export function provision({ name, iso, imageMatch = "Enterprise Evaluation", memoryMB = 4096, cpus = 4, sizeGB = 80, switchName = "Default Switch", readySeconds = 2400 }) {
  const vmDir = path.join(labRoot(), "vms", name)
  mkdirSync(vmDir, { recursive: true })
  const credFile = path.join(labRoot(), name + ".cred.json")
  const cred = { user: "agenv", password: "Ag-" + randomBytes(12).toString("base64url") + "9!" }
  if (!existsSync(credFile)) writeFileSync(credFile, JSON.stringify(cred))
  const { user, password } = JSON.parse(readFileSync(credFile, "utf8"))
  const log = path.join(vmDir, "provision.log")
  const job = startElevated(SCRIPT, {
    op: "provision", name, iso, imageMatch, memoryMB, cpus, sizeGB, switch: switchName, readySeconds, vmDir, log, user, password,
    computerName: name.replace(/[^A-Za-z0-9-]/g, "").slice(0, 15),
  })
  return { ...job, name, vmDir, credFile, log, iso }
}

export function snapshot(guest, snapshotName = "base") {
  return call(guest, "snapshot", { snapshotName })
}

export function restore(guest) {
  return call(guest, "restore", { snapshotName: guest.snapshotName ?? "base" })
}

export async function run(guest, exe, args = []) {
  return call(guest, "run", { exe, args })
}

export function collect(guest, guestPath, dest) {
  return call(guest, "collect", { guestPath, dest })
}

export function discard(guest) {
  return call(guest, "discard")
}

export function state(guest) {
  return call(guest, "state")
}

export function facts(guest) {
  return call(guest, "facts")
}

// A diskless throwaway VM, so discard can be exercised without touching a registered guest.
export async function scratch(name) {
  const vmDir = path.join(labRoot(), "vms", name)
  const out = await runElevated(SCRIPT, { op: "scratch", name, vmDir })
  if (!out.ok) throw new Error("scratch failed: " + out.error)
  return out.result
}

export const newScratchName = () => "agenv-scratch-" + randomUUID().slice(0, 8)
