// Tier G for lifecycle adapters: load a profile onto a clean guest restored from its base
// snapshot and prove the selected route. The guest runs agenv on a pinned official Node it was
// handed (outside any PATH) with the committed tree, so another writer's unfinished files never
// reach it. A load plans exactly the listed installs, the approved load runs them and each must
// be seen from a fresh launch (a desktop-session task on Windows, a login shell on Linux), and a
// second load started the way a new terminal would be has nothing to do. Loads run detached in
// the guest and are polled, since an install outlasts one guest command.
//   selected: { windows: [{ id, version, command }], linux: [...] }, in expected plan order
//   prepare:  { windows: [argv...], linux: [argv...] }, run before the absence check, e.g. to
//             remove a tool the base image ships so the route has something to install
import { mkdirSync, writeFileSync } from "node:fs"
import path from "node:path"
import { ROOT } from "../helpers/harness.mjs"
const RUNTIME = {
  windows: { file: "node-v22.11.0-win-x64.zip", sha256: "905373a059aecaf7f48c1ce10ffbd5334457ca00f678747f19db5ea7d256c236" },
  linux: { file: "node-v22.11.0-linux-x64.tar.xz", sha256: "83bf07dd343002a26211cf1fcd46a9d9534219aad42ee02847816940bf610a72" },
}
const POWERSHELL = "C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe"
const psText = (text) => [POWERSHELL, "-NoProfile", "-NonInteractive", "-EncodedCommand", Buffer.from(text, "utf16le").toString("base64")]
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

export async function guestLoad(ctx, target, selected, prepare = {}) {
  const { pickGuest, restoreGuest, guestRun, lab } = await import("../helpers/lab.mjs")
  const { download } = await import("../../src/download.mjs")
  const { cpSync } = await import("node:fs")
  const os = await import("node:os")
  const guest = pickGuest(target.guest)
  if (!guest || !selected[guest.os]) return ctx.inconclusive("no registered guest named " + target.guest + " for this case")
  const win = guest.os === "windows"
  const rt = RUNTIME[guest.os]
  let archive
  try { archive = await download({ url: "https://nodejs.org/dist/v22.11.0/" + rt.file, sha256: rt.sha256, cacheDir: path.join(os.tmpdir(), "agenv-node-cache") }) }
  catch (e) { return ctx.inconclusive("could not fetch the pinned Node runtime: " + e.code) }
  const stage = ctx.tmp("stage")
  const app = path.join(stage, "app")
  // The guest gets the committed tree, so another writer's unfinished files in the shared
  // checkout never reach it, plus the installed runtime dependencies.
  const { execFileSync } = await import("node:child_process")
  const commit = execFileSync("git", ["-C", ROOT, "rev-parse", "HEAD"], { encoding: "utf8" }).trim()
  mkdirSync(app, { recursive: true })
  execFileSync("git", ["-C", ROOT, "archive", "--format=tar", "-o", path.join(stage, "app.tar"), commit, "bin", "src", "schemas", "adapters", "package.json"])
  execFileSync("tar", ["-xf", path.join(stage, "app.tar"), "-C", app])
  cpSync(path.join(ROOT, "node_modules"), path.join(app, "node_modules"), { recursive: true })
  ctx.check("staged-committed-tree", true, { commit })
  const profile = path.join(stage, "profile")
  mkdirSync(profile, { recursive: true })
  writeFileSync(path.join(profile, "manifest.json"), JSON.stringify({ files: [], dirs: [], tools: selected[guest.os] }))
  const base = win ? "C:\\agenv-run" : "/var/tmp/agenv-run"
  const j = (...p) => (win ? p.join("\\") : p.join("/"))
  const nodeExe = win ? j(base, "node", "node-v22.11.0-win-x64", "node.exe") : j(base, "node", "bin", "node")
  const runner = win
    ? ["param([string]$Out, [string]$Approve)", "$a = @('" + j(base, "app", "bin", "agenv.mjs") + "', 'load', '--data-root', '" + j(base, "profile") + "', '--json', '--state-root', '" + j(base, "state") + "')", "if ($Approve) { $a += @('--approve', $Approve) }", "& '" + nodeExe + "' @a 1> \"$Out.json\" 2> \"$Out.err\"", "Set-Content -LiteralPath \"$Out.exit\" -Value $LASTEXITCODE"].join("\r\n")
    : ["#!/bin/sh", "out=$1; shift", "'" + nodeExe + "' '" + j(base, "app", "bin", "agenv.mjs") + "' load --data-root '" + j(base, "profile") + "' --json --state-root '" + j(base, "state") + "' \"$@\" > \"$out.json\" 2> \"$out.err\"", "echo $? > \"$out.exit\""].join("\n") + "\n"
  writeFileSync(path.join(stage, win ? "run.ps1" : "run.sh"), runner)
  if (!(await restoreGuest(ctx, guest))) return
  const pushes = [[archive.path, j(base, rt.file)], [app, j(base, "app")], [profile, j(base, "profile")], [path.join(stage, win ? "run.ps1" : "run.sh"), j(base, win ? "run.ps1" : "run.sh")]]
  for (const [src, dest] of pushes) {
    const pushed = await lab(ctx, ["push", "--name", guest.name, "--src", src, "--dest", dest], { timeoutMs: 600_000 })
    ctx.check("pushed-" + path.basename(dest), pushed.record.exit === 0 && pushed.json?.dest === dest && (src === archive.path ? pushed.json?.sha256?.toLowerCase() === rt.sha256 : true), pushed.json)
  }
  const unpacked = win
    ? await guestRun(ctx, guest, psText("Expand-Archive -LiteralPath '" + j(base, rt.file) + "' -DestinationPath '" + j(base, "node") + "' -Force; New-Item -ItemType Directory -Force '" + j(base, "out") + "' | Out-Null; 'ok'"))
    : await guestRun(ctx, guest, ["/bin/sh", "-c", "mkdir -p " + j(base, "node") + " " + j(base, "out") + " && tar -xJf " + j(base, rt.file) + " -C " + j(base, "node") + " --strip-components=1 && " + nodeExe + " --version"])
  ctx.check("runtime-unpacked", unpacked?.exit === 0, { exit: unpacked?.exit, stderr: (unpacked?.stderr ?? "").slice(0, 300) })
  for (const [i, argv] of (prepare[guest.os] ?? []).entries()) {
    const p = await guestRun(ctx, guest, argv)
    ctx.check("prepared-" + i, p?.exit === 0, { argv, exit: p?.exit, stderr: (p?.stderr ?? "").slice(0, 300) })
  }
  const before = win ? await guestRun(ctx, guest, psText("[bool](Get-Command " + selected.windows.at(-1).command + " -ErrorAction SilentlyContinue)")) : await guestRun(ctx, guest, ["/bin/bash", "-lc", "command -v " + selected.linux.at(-1).command + " || echo absent"])
  ctx.check("prerequisite-absent-before", win ? /False/.test(before?.stdout ?? "") : /absent/.test(before?.stdout ?? ""), { stdout: (before?.stdout ?? "").trim() })
  // Starts one load detached, as a new terminal would (a desktop-session task on Windows, a login
  // shell on Linux), and waits for its exit file.
  const load = async (step, approve) => {
    const out = j(base, "out", step)
    if (win) {
      const task = "agenv-prereq-" + step
      const startText = "$u = [Security.Principal.WindowsIdentity]::GetCurrent().Name; $arg = '-NoProfile -NonInteractive -ExecutionPolicy Bypass -File \"" + j(base, "run.ps1") + "\" -Out \"" + out + "\"" + (approve ? " -Approve " + approve : "") + "'; $act = New-ScheduledTaskAction -Execute '" + POWERSHELL + "' -Argument $arg; $set = New-ScheduledTaskSettingsSet -Hidden -ExecutionTimeLimit (New-TimeSpan -Minutes 30); Register-ScheduledTask -TaskName '" + task + "' -Action $act -Settings $set -Principal (New-ScheduledTaskPrincipal -UserId $u -LogonType Interactive -RunLevel Highest) -Force | Out-Null; Start-ScheduledTask -TaskName '" + task + "'; 'started'"
      const started = await guestRun(ctx, guest, psText(startText))
      ctx.check("load-" + step + "-started", /started/.test(started?.stdout ?? ""), { exit: started?.exit, stderr: (started?.stderr ?? "").slice(0, 300) })
    } else {
      const started = await guestRun(ctx, guest, ["/bin/bash", "-lc", "nohup /bin/sh " + j(base, "run.sh") + " " + out + (approve ? " --approve " + approve : "") + " >/dev/null 2>&1 & echo started"])
      ctx.check("load-" + step + "-started", /started/.test(started?.stdout ?? ""), { exit: started?.exit })
    }
    const deadline = Date.now() + 25 * 60_000
    while (Date.now() < deadline) {
      await sleep(10_000)
      const polled = win
        ? await guestRun(ctx, guest, psText("if (Test-Path -LiteralPath '" + out + ".exit') { 'EXIT=' + (Get-Content -Raw -LiteralPath '" + out + ".exit').Trim(); Get-Content -Raw -LiteralPath '" + out + ".json' } else { 'pending' }"))
        : await guestRun(ctx, guest, ["/bin/sh", "-c", "if [ -f " + out + ".exit ]; then echo EXIT=$(cat " + out + ".exit); cat " + out + ".json; else echo pending; fi"])
      const text = polled?.stdout ?? ""
      const m = text.match(/EXIT=(\d+)/)
      if (!m) continue
      let json = null
      try { json = JSON.parse(text.slice(text.indexOf("{"))) } catch {}
      return { exit: Number(m[1]), json }
    }
    return { exit: null, json: null }
  }
  const want = selected[guest.os]
  const plan = await load("plan")
  const actions = plan.json?.plan?.actions ?? []
  ctx.check("guest-plan-installs-only-what-is-missing", plan.exit === 3 && JSON.stringify(actions.map((a) => a.adapterId + ":" + a.operation)) === JSON.stringify(want.map((w) => w.id + ":install")) && !actions.some((a) => a.blocked), { exit: plan.exit, actions })
  const applied = await load("apply", plan.json?.plan?.digest ?? "0".repeat(64))
  const results = applied.json?.results ?? []
  ctx.check("guest-install-verified-by-fresh-launch", applied.exit === 0 && results.length === want.length && want.every((w, i) => results[i]?.status === "changed" && new RegExp(w.id + " " + w.version.replaceAll(".", "\\.") + " (?:starts from|is found by) a fresh launch").test(results[i]?.summary ?? "")), { exit: applied.exit, results })
  const again = await load("again")
  ctx.check("guest-second-load-noop", again.exit === 0 && (again.json?.plan?.actions ?? []).length === 0, { exit: again.exit, actions: again.json?.plan?.actions })
}

