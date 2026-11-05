// Stages the product into a restored clean guest for the ecosystem adapters' live cases: a pinned
// Node, the shipped src/ and adapters/ with their dependencies, and a driver file, all pushed by the
// lab so the guest needs no network for them. A guest is held through the lab's lock file for the
// whole run, so two live runs never share one guest.
import { cpSync, mkdirSync, rmSync, writeFileSync } from "node:fs"
import os from "node:os"
import path from "node:path"
import { ROOT } from "../helpers/harness.mjs"

// Windows: the zip the cli case already pins; Linux: nodejs.org v24.22.1 (SHASUMS256.txt, read 2026-11-03).
export const NODE = {
  windows: { url: "https://nodejs.org/dist/v22.11.0/node-v22.11.0-win-x64.zip", sha256: "905373a059aecaf7f48c1ce10ffbd5334457ca00f678747f19db5ea7d256c236", dir: "node-v22.11.0-win-x64" },
  linux: { url: "https://nodejs.org/dist/v24.22.1/node-v24.22.1-linux-x64.tar.xz", sha256: "6c172a9ab6718f7b801fb5a7bd486af2ee5e32758086a04b84fcce2aa77095e6" },
}

const lockDir = () => path.join(process.env.AGENV_LAB_ROOT ?? (process.platform === "win32" ? (process.env.SystemDrive ?? "C:") + "\\agenv-lab" : path.join(os.homedir(), ".agenv-lab")), "locks")

// Takes the guest's lock or reports why not; the caller releases it in finally.
export function lockGuest(name, caseName) {
  mkdirSync(lockDir(), { recursive: true })
  const file = path.join(lockDir(), name + ".lock")
  try { writeFileSync(file, "adapter_ecosystem " + caseName + " " + new Date().toISOString() + "\n", { flag: "wx" }) }
  catch { return { held: false, file } }
  return { held: true, file, release: () => rmSync(file, { force: true }) }
}

// Waits while another run (D's load, E's lab work) holds the guest, then takes it by exclusive create.
// The repokit CI runner frees the lock between jobs and takes it back within seconds while jobs are
// queued, so a slow retry never wins the gap; one every two seconds does.
export async function lockGuestWait(name, caseName, { timeoutMs = 3_600_000, retryMs = 2_000 } = {}) {
  const end = Date.now() + timeoutMs
  for (;;) {
    const lock = lockGuest(name, caseName)
    if (lock.held || Date.now() > end) return lock
    await new Promise((r) => setTimeout(r, retryMs))
  }
}

export const ps = (script) => ["C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe", "-NoProfile", "-NonInteractive", "-EncodedCommand", Buffer.from(script, "utf16le").toString("base64")]

export async function stage(ctx, guest, { driver, extra = [] }) {
  const { restoreGuest, guestRun, lab } = await import("../helpers/lab.mjs")
  const { download } = await import("../../src/download.mjs")
  const win = guest.os === "windows"
  const pin = win ? NODE.windows : NODE.linux
  let node
  try { node = await download({ url: pin.url, sha256: pin.sha256, cacheDir: path.join(os.tmpdir(), "agenv-node-cache") }) }
  catch (e) { ctx.inconclusive("could not fetch the pinned Node: " + e.code); return null }
  const prepared = []
  for (const x of extra) prepared.push(await x())
  const host = ctx.tmp("stage")
  const app = path.join(host, "app")
  for (const part of ["src", "schemas", "adapters", "node_modules", "package.json"]) cpSync(path.join(ROOT, part), path.join(app, part), { recursive: true })
  writeFileSync(path.join(host, "driver.mjs"), driver)
  if (!(await restoreGuest(ctx, guest))) return null
  const base = win ? "C:\\agenv-g" : "/var/tmp/agenv-g"
  const join = (...p) => (win ? path.win32 : path.posix).join(base, ...p)
  const pushes = [[node.path, join(win ? "node.zip" : "node.tar.xz")], [app, join("app")], [path.join(host, "driver.mjs"), join("driver.mjs")], ...prepared.map((f) => [f.src, join(f.dest)])]
  if (!win) await guestRun(ctx, guest, ["mkdir", "-p", base])
  for (const [src, dest] of pushes) {
    const r = await lab(ctx, ["push", "--name", guest.name, "--src", src, "--dest", dest], { timeoutMs: 600_000 })
    ctx.check("pushed-" + path.basename(dest), r.record.exit === 0 && r.json?.dest === dest, r.json)
  }
  const unpack = win
    ? await guestRun(ctx, guest, ps("Expand-Archive -LiteralPath " + join("node.zip") + " -DestinationPath " + join("node") + " -Force; 'ok'"))
    : await guestRun(ctx, guest, ["/bin/sh", "-c", "mkdir -p " + join("node") + " && tar -xJf " + join("node.tar.xz") + " -C " + join("node") + " --strip-components=1 && echo ok"])
  ctx.check("node-unpacked", unpack?.exit === 0, { exit: unpack?.exit, stderr: String(unpack?.stderr ?? "").slice(-300) })
  const nodeExe = win ? join("node", pin.dir, "node.exe") : join("node", "bin", "node")
  const url = (...p) => "file://" + (win ? "/" + join(...p).replaceAll("\\", "/") : join(...p))
  return {
    base, join, url, nodeExe, win,
    async run(args) {
      if (win) {
        // An install inside the driver outlasts lab's 80 s default, so the run names its own limit.
        const r = await guestRun(ctx, guest, [nodeExe, join("driver.mjs"), ...args], { timeoutMs: 1_500_000 })
        // A driver that printed no JSON result returns out: null with why; every case checks out.
        let out = null
        let unparsed = ""
        try { out = JSON.parse(String(r?.stdout ?? "").trim().split("\n").pop()) } catch (e) { unparsed = "driver output was not JSON: " + e.message + "\n" }
        return { exit: r?.exit, out, stderr: unparsed + String(r?.stderr ?? "").slice(-600) }
      }
      // A Linux lab run ends after 80 s, shorter than an npm install, so the driver runs detached and
      // its result file is polled; the watchdog in the case bounds the whole run.
      const q = (s) => "'" + String(s).replaceAll("'", "'\\''") + "'"
      const res = join("driver.out")
      await guestRun(ctx, guest, ["/bin/sh", "-c", "rm -f " + res + " " + res + ".done; (" + [nodeExe, join("driver.mjs"), ...args].map(q).join(" ") + " > " + res + " 2> " + res + ".err; echo $? > " + res + ".done) </dev/null >/dev/null 2>&1 &"])
      for (let i = 0; i < 240; i++) {
        const done = await guestRun(ctx, guest, ["/bin/sh", "-c", "cat " + res + ".done 2>/dev/null"])
        if (String(done?.stdout ?? "").trim()) {
          const o = await guestRun(ctx, guest, ["/bin/sh", "-c", "tail -n 1 " + res + "; echo; tail -c 600 " + res + ".err >&2"])
          let out = null
          let unparsed = ""
          try { out = JSON.parse(String(o?.stdout ?? "").trim().split("\n")[0]) } catch (e) { unparsed = "driver output was not JSON: " + e.message + "\n" }
          return { exit: Number(String(done.stdout).trim()), out, stderr: unparsed + String(o?.stderr ?? "") }
        }
        await new Promise((r) => setTimeout(r, 5000))
      }
      return { exit: null, out: null, stderr: "driver did not finish within 20 minutes" }
    },
    sh: (argv) => guestRun(ctx, guest, argv),
  }
}
