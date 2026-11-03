// Hyper-V backend: the six driver operations, each one elevated call into hyperv.ps1. Provision
// takes minutes, so it starts detached and is finished by polling its result file.
import { execFileSync, spawn } from "node:child_process"
import { DEFAULT_RUN_TIMEOUT_MS } from "../driver.mjs"
import { randomBytes, randomUUID } from "node:crypto"
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { runElevated, startElevated } from "../elevate.mjs"
import { labRoot } from "../registry.mjs"

const SCRIPT = path.join(path.dirname(fileURLToPath(import.meta.url)), "hyperv.ps1")
export const backend = "hyperv"

function credentials(guest) {
  // A scratch guest has no disk and no account; only operations that enter a guest need one.
  if (!guest.credFile || guest.os === "linux") return {}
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

export async function restore(guest) {
  const r = await call(guest, "restore", { snapshotName: guest.snapshotName ?? "base", os: guest.os })
  if (guest.os !== "linux") return r
  return { ...r, ready: await waitSsh(guest, 70_000), readyAt: new Date().toISOString() }
}

// A command the watchdog ended has no exit status of its own: whatever code the killed client
// returned (0 on Windows for ssh.exe) must never read as success.
export const guestExit = ({ code, timedOut }) => (timedOut ? { exit: null, timedOut: true } : { exit: code, timedOut: false })

export async function run(guest, exe, args = [], { timeoutMs = DEFAULT_RUN_TIMEOUT_MS } = {}) {
  if (guest.os !== "linux") return { timedOut: false, ...(await call(guest, "run", { exe, args }, { timeoutMs: timeoutMs + 30_000 })) }
  const runStartedAt = new Date().toISOString()
  const r = await ssh(guest, [exe, ...args], { timeoutMs })
  const facts = await ssh(guest, ["sh", "-c", ". /etc/os-release; echo \"$PRETTY_NAME $(uname -r)\"; hostname"])
  const [build, computerName] = facts.stdout.trim().split("\n")
  return { runStartedAt, runEndedAt: r.endedAt, exit: r.exit, timedOut: r.timedOut, timeoutMs, stdout: r.stdout, stderr: r.stderr, build, computerName }
}

export async function collect(guest, guestPath, dest) {
  if (guest.os !== "linux") return call(guest, "collect", { guestPath, dest })
  mkdirSync(dest, { recursive: true })
  const r = await ssh(guest, ["cat", guestPath], { raw: true })
  if (r.exit !== 0) throw new Error("collect failed: exit " + r.exit)
  const file = path.join(dest, path.posix.basename(guestPath))
  writeFileSync(file, r.raw)
  return { collected: [{ path: file, bytes: r.raw.length }] }
}

// The guest's display as Hyper-V renders it, saved as a JPEG at dest.
export async function capture(guest, dest, { width = 1024, height = 768 } = {}) {
  return call(guest, "capture", { dest, width, height })
}

// Copies a host file or directory into the guest at dest and returns the copy's sha256 (files).
export async function push(guest, src, dest) {
  if (guest.os !== "linux") return call(guest, "push", { src, dest }, { timeoutMs: 600_000 })
  const r = await ssh(guest, ["mkdir", "-p", path.posix.dirname(dest)])
  if (r.exit !== 0) throw new Error("push could not create " + path.posix.dirname(dest))
  const scp = await new Promise((resolve) => {
    const child = spawn("scp", ["-r", "-q", "-i", guest.keyFile, "-o", "BatchMode=yes", "-o", "StrictHostKeyChecking=no", "-o", "UserKnownHostsFile=" + (process.platform === "win32" ? "NUL" : "/dev/null"), "-o", "LogLevel=ERROR", src, guest.user + "@" + guest.ip + ":" + dest], { windowsHide: true, stdio: "ignore" })
    child.on("error", () => resolve(null))
    child.on("close", resolve)
  })
  if (scp !== 0) throw new Error("scp exited " + scp)
  const h = await ssh(guest, ["sh", "-c", "[ -f \"$1\" ] && sha256sum \"$1\" | cut -d' ' -f1; true", "sh", dest])
  return { dest, sha256: h.stdout.trim() || null }
}

// Linux guests are reached over SSH with a per-guest key; the address is read from the Hyper-V
// adapter (KVP) or, without integration daemons, from the host's neighbour table for its MAC.
const posixQuote = (s) => "'" + String(s).replaceAll("'", "'\\''") + "'"

function ssh(guest, argv, { timeoutMs = 80_000, raw = false } = {}) {
  return new Promise((resolve) => {
    const child = spawn("ssh", [
      "-i", guest.keyFile, "-o", "BatchMode=yes", "-o", "StrictHostKeyChecking=no", "-o", "UserKnownHostsFile=" + (process.platform === "win32" ? "NUL" : "/dev/null"),
      "-o", "LogLevel=ERROR", "-o", "ConnectTimeout=8", guest.user + "@" + guest.ip, argv.map(posixQuote).join(" "),
    ], { windowsHide: true, stdio: ["ignore", "pipe", "pipe"] })
    const out = []
    const err = []
    let timedOut = false
    const timer = setTimeout(() => { timedOut = true; child.kill() }, timeoutMs)
    child.stdout.on("data", (b) => out.push(b))
    child.stderr.on("data", (b) => err.push(b))
    child.on("error", () => {})
    child.on("close", (code) => {
      clearTimeout(timer)
      const buf = Buffer.concat(out)
      resolve({ ...guestExit({ code, timedOut }), stdout: buf.toString("utf8"), raw: raw ? buf : undefined, stderr: Buffer.concat(err).toString("utf8"), endedAt: new Date().toISOString() })
    })
  })
}

async function waitSsh(guest, ms) {
  const deadline = Date.now() + ms
  while (Date.now() < deadline) {
    if ((await ssh(guest, ["true"], { timeoutMs: 15_000 })).exit === 0) return true
    await new Promise((r) => setTimeout(r, 3000))
  }
  return false
}

export async function address(guest) {
  const r = await call(guest, "ip")
  return [...r.kvp, ...r.arp].find((ip) => !ip.startsWith("169.254.")) ?? null
}

const USER_DATA = (pub) => [
  "#cloud-config",
  "users:",
  "  - name: agenv",
  "    sudo: ALL=(ALL) NOPASSWD:ALL",
  "    shell: /bin/bash",
  "    ssh_authorized_keys:",
  "      - " + pub,
  "ssh_pwauth: false",
  "",
].join("\n")

// Starts provisioning an Ubuntu LTS guest from a cloud image (qcow2), converted with qemu-img.
export function provisionLinux({ name, image, qemuImg, memoryMB = 2048, cpus = 2, sizeGB = 32, switchName = "Default Switch" }) {
  const vmDir = path.join(labRoot(), "vms", name)
  mkdirSync(vmDir, { recursive: true })
  const keyFile = path.join(labRoot(), name + ".key")
  if (!existsSync(keyFile)) execFileSync("ssh-keygen", ["-t", "ed25519", "-N", "", "-q", "-C", name, "-f", keyFile], { windowsHide: true })
  const converted = path.join(labRoot(), "calls", name + ".converted.vhdx")
  rmSync(converted, { force: true })
  mkdirSync(path.dirname(converted), { recursive: true })
  execFileSync(qemuImg, ["convert", "-O", "vhdx", "-o", "subformat=dynamic", image, converted], { windowsHide: true, timeout: 85_000 })
  const log = path.join(vmDir, "provision.log")
  const pub = readFileSync(keyFile + ".pub", "utf8").trim()
  const job = startElevated(SCRIPT, {
    op: "provision-linux", name, memoryMB, cpus, sizeGB, switch: switchName, vmDir, log, convertedVhd: converted,
    userData: USER_DATA(pub), metaData: "instance-id: " + name + "\nlocal-hostname: " + name + "\n",
  })
  return { ...job, name, vmDir, keyFile, user: "agenv", log, image }
}

export { ssh, waitSsh }

export function discard(guest) {
  return call(guest, "discard")
}

export function state(guest) {
  return call(guest, "state")
}

export function desktop(guest) {
  // Restart plus first sign-in takes minutes; callers run lab rebase detached and poll it.
  return call(guest, "desktop", {}, { timeoutMs: 900_000 })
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
