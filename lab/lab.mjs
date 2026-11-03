#!/usr/bin/env node
// Validation lab CLI. Every command prints one JSON document.
//   node lab/lab.mjs probe                       host facts and the rung they select
//   node lab/lab.mjs list                        registered guests
//   node lab/lab.mjs provision --name N --iso F  start building a Windows evaluation guest
//   node lab/lab.mjs provision --name N --os linux --image F --qemu-img Q   start an Ubuntu cloud-image guest
//   node lab/lab.mjs status --name N             finish a provision job and register the guest
//   node lab/lab.mjs restore|state|discard --name N
//   node lab/lab.mjs run --name N [--timeout-ms 80000] -- <exe> [args...]
//   node lab/lab.mjs collect --name N --path <guest path> --dest <host dir>
//   node lab/lab.mjs push --name N --src <host path> --dest <guest path>
//   node lab/lab.mjs capture --name N --dest <file.jpg>   the guest display as Hyper-V renders it, 1024x768
//   node lab/lab.mjs rebase --name N              re-read guest facts and retake its base snapshot
//   node lab/lab.mjs scratch --name N             register a diskless throwaway guest to discard
//   node lab/lab.mjs probe --facts F [--consent denied]   select a rung for recorded host facts
// Guests, disks, credentials and jobs live in the lab root (AGENV_LAB_ROOT, default C:\agenv-lab).
import { mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync, existsSync } from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { parseArgs } from "node:util"
import { loadBackend, parseTimeout, refuseHostTarget, selectRung } from "./driver.mjs"
import { pollElevated } from "./elevate.mjs"
import { probeHost } from "./probe.mjs"
import { getGuest, labRoot, listGuests, removeGuest, saveGuest } from "./registry.mjs"

const EVAL_TERM_DAYS = 90

export function evaluationExpiry(facts) {
  if (!/eval/i.test(String(facts.edition ?? "") + " " + String(facts.licenseName ?? ""))) return null
  const minutes = Number(facts.graceMinutes)
  const measuredAt = Date.parse(facts.guestNow)
  return {
    termDays: EVAL_TERM_DAYS,
    graceMinutes: Number.isFinite(minutes) ? minutes : null,
    expires: Number.isFinite(minutes) && minutes > 0 ? new Date(measuredAt + minutes * 60_000).toISOString() : null,
    measuredAt: facts.guestNow,
    licenseName: facts.licenseName ?? null,
    licenseDescription: facts.licenseDescription ?? null,
  }
}

const jobFile = (name) => path.join(labRoot(), "jobs", name + ".json")

// A Linux job is finished in steps a poll can afford: find the address, wait for SSH, let
// cloud-init finish, read the release, then take the base snapshot and register the guest.
async function finishLinux(name, job, started) {
  const backend = await loadBackend("hyperv")
  const guest = { name, os: "linux", backend: "hyperv", keyFile: job.keyFile, user: job.user }
  guest.ip = await backend.address(guest)
  if (!guest.ip) return { done: false, phase: "waiting for an address" }
  if (!(await backend.waitSsh(guest, 30_000))) return { done: false, phase: "waiting for ssh", ip: guest.ip }
  const ci = await backend.ssh(guest, ["cloud-init", "status", "--wait"], { timeoutMs: 60_000 })
  if (ci.exit !== 0) return { done: false, phase: "cloud-init", exit: ci.exit, status: ci.stdout.trim() }
  const rel = await backend.ssh(guest, ["sh", "-c", ". /etc/os-release; echo \"$PRETTY_NAME $(uname -r)\"; cat /etc/cloud/build.info 2>/dev/null | sed -n 's/^serial: //p'"])
  const [build, serial] = rel.stdout.trim().split("\n")
  const snap = await backend.snapshot(guest, "base")
  const record = saveGuest({
    ...guest,
    vmId: started.vmId,
    vhd: started.vhd,
    mac: started.mac,
    image: { file: job.image, serial: serial ?? null },
    guestBuild: build,
    evaluation: null,
    snapshotId: snap.snapshotId,
    snapshotName: snap.snapshotName,
    snapshotCreatedAt: snap.createdAt,
    provisionedAt: new Date().toISOString(),
    probe: job.probe,
    selection: job.selection,
  })
  return { done: true, ok: true, registered: record }
}

export async function main(argv) {
  const [cmd, ...rest] = argv
  const dash = rest.indexOf("--")
  const own = dash === -1 ? rest : rest.slice(0, dash)
  const tail = dash === -1 ? [] : rest.slice(dash + 1)
  const { values } = parseArgs({
    args: own,
    options: {
      name: { type: "string" }, iso: { type: "string" }, consent: { type: "string" }, facts: { type: "string" }, path: { type: "string" }, dest: { type: "string" },
      os: { type: "string" }, image: { type: "string" }, "qemu-img": { type: "string" }, src: { type: "string" }, "timeout-ms": { type: "string" },
    },
    allowPositionals: false,
  })
  const out = (o) => process.stdout.write(JSON.stringify(o, null, 2) + "\n")
  if (cmd === "probe") {
    const facts = values.facts ? JSON.parse(readFileSync(values.facts, "utf8")) : probeHost()
    return out({ facts, simulated: Boolean(values.facts), selection: selectRung(facts, { consent: values.consent }) })
  }
  if (cmd === "list") return out({ labRoot: labRoot(), guests: listGuests().map(({ credFile, ...g }) => g) })
  const refusal = refuseHostTarget(values.name)
  if (refusal) throw Object.assign(new Error(refusal), { exitCode: 2 })
  if (cmd === "provision") {
    if (values.os === "linux") {
      if (!values.image || !existsSync(values.image) || !values["qemu-img"]) throw Object.assign(new Error("--os linux needs --image and --qemu-img"), { exitCode: 2 })
      const facts = probeHost()
      const selection = selectRung(facts)
      if (selection.rung !== "hyperv") throw Object.assign(new Error("provision needs the hyperv rung; probe selected " + selection.rung), { exitCode: 3 })
      const backend = await loadBackend("hyperv")
      const job = backend.provisionLinux({ name: values.name, image: path.resolve(values.image), qemuImg: values["qemu-img"] })
      mkdirSync(path.dirname(jobFile(values.name)), { recursive: true })
      writeFileSync(jobFile(values.name), JSON.stringify({ ...job, os: "linux", probe: facts, selection }, null, 2))
      return out({ started: true, ...job })
    }
    if (!values.iso || !existsSync(values.iso)) throw Object.assign(new Error("--iso must name an existing image"), { exitCode: 2 })
    const facts = probeHost()
    const selection = selectRung(facts)
    if (selection.rung !== "hyperv") throw Object.assign(new Error("provision needs the hyperv rung; probe selected " + selection.rung), { exitCode: 3 })
    const backend = await loadBackend("hyperv")
    const job = backend.provision({ name: values.name, iso: path.resolve(values.iso) })
    mkdirSync(path.dirname(jobFile(values.name)), { recursive: true })
    writeFileSync(jobFile(values.name), JSON.stringify({ ...job, probe: facts, selection }, null, 2))
    return out({ started: true, ...job })
  }
  if (cmd === "status") {
    const job = JSON.parse(readFileSync(jobFile(values.name), "utf8"))
    const st = pollElevated(job)
    const logTail = existsSync(job.log) ? readFileSync(job.log, "utf8").trim().split("\n").slice(-3) : []
    if (!st.done) return out({ done: false, logTail })
    if (!st.ok) return out({ done: true, ok: false, error: st.error, logTail })
    if (job.os === "linux") return out(await finishLinux(values.name, job, st.result))
    const r = st.result
    const record = saveGuest({
      name: values.name,
      backend: "hyperv",
      os: "windows",
      vmId: r.vmId,
      vhd: r.vhd,
      image: { iso: job.iso, index: r.image.index, name: r.image.name },
      guestBuild: r.guest.build,
      edition: r.guest.edition,
      productName: r.guest.productName,
      displayVersion: r.guest.displayVersion,
      evaluation: evaluationExpiry(r.guest),
      snapshotId: r.snapshot.snapshotId,
      snapshotName: r.snapshot.snapshotName,
      snapshotCreatedAt: r.snapshot.createdAt,
      provisionedAt: r.provisionedAt,
      probe: job.probe,
      selection: job.selection,
      credFile: job.credFile,
    })
    const { credFile, ...shown } = record
    return out({ done: true, ok: true, registered: shown })
  }
  if (cmd === "scratch") {
    const backend = await loadBackend(selectRung(probeHost()).rung)
    const made = await backend.scratch(values.name)
    saveGuest({ name: values.name, backend: backend.backend, scratch: true, vmId: made.vmId })
    return out({ registered: values.name, ...made })
  }
  const guest = getGuest(values.name)
  if (!guest) throw Object.assign(new Error("no registered guest named " + values.name), { exitCode: 3 })
  const backend = await loadBackend(guest.backend)
  if (cmd === "restore") return out(await backend.restore(guest))
  if (cmd === "state") return out(await backend.state(guest))
  if (cmd === "discard") {
    const r = await backend.discard(guest)
    if (r.discarded && r.gone) {
      rmSync(path.join(labRoot(), "vms", guest.name), { recursive: true, force: true })
      if (guest.credFile) rmSync(guest.credFile, { force: true })
      removeGuest(guest.name)
    }
    return out(r)
  }
  if (cmd === "collect") {
    if (!values.path || !values.dest) throw Object.assign(new Error("collect needs --path and --dest"), { exitCode: 2 })
    return out(await backend.collect(guest, values.path, path.resolve(values.dest)))
  }
  if (cmd === "capture") {
    if (!values.dest) throw Object.assign(new Error("capture needs --dest <file.jpg>"), { exitCode: 2 })
    return out(await backend.capture(guest, path.resolve(values.dest)))
  }
  if (cmd === "push") {
    if (!values.src || !existsSync(values.src) || !values.dest) throw Object.assign(new Error("push needs an existing --src and a --dest"), { exitCode: 2 })
    return out(await backend.push(guest, path.resolve(values.src), values.dest))
  }
  if (cmd === "rebase") {
    if (guest.os === "windows" && !guest.desktopSession) {
      await backend.desktop(guest)
      guest.desktopSession = true
    }
    const facts = await backend.facts(guest)
    const snap = await backend.snapshot(guest, guest.snapshotName ?? "base")
    const record = saveGuest({
      ...guest,
      guestBuild: facts.build,
      evaluation: evaluationExpiry(facts),
      snapshotId: snap.snapshotId,
      snapshotName: snap.snapshotName,
      snapshotCreatedAt: snap.createdAt,
      rebasedFrom: guest.snapshotId,
    })
    const { credFile, ...shown } = record
    return out({ rebased: true, guest: shown })
  }
  if (cmd === "run") {
    if (!tail.length) throw Object.assign(new Error("run needs -- <exe> [args...]"), { exitCode: 2 })
    return out(await backend.run(guest, tail[0], tail.slice(1), { timeoutMs: parseTimeout(values["timeout-ms"]) }))
  }
  throw Object.assign(new Error("unknown command " + cmd), { exitCode: 2 })
}

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main(process.argv.slice(2)).catch((e) => {
    process.stderr.write(String(e?.message ?? e) + "\n")
    process.exit(e?.exitCode ?? 1)
  })
}
