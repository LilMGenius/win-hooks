// Task 45's personal migration as a repeatable case. Happy reads the personal repository Q and the
// product snapshot S (both read-only, at AGENV_PERSONAL_REPO and the snapshotDefaults localPath),
// writes the parity ledger and requires every path to be reproduced, excluded as a credential or
// key store, or missing with the adapter gap that caused it; S must be private and hold no
// secrets/ path. Failure plants a fixture Q holding a path no adapter owns (the ledger must name it
// and the case must exit nonzero) and checks a save without secret confirmation left secrets out.
// Live loads S on a clean Windows guest with the release candidate binary and requires the
// approved load to finish and a second load to have nothing to do.
// The guest is held through the lab lock for the whole run: the repokit CI runner restores the same
// guest to base before and after every job it takes from that lock (measured 2026-11-05: a 2-hour run
// whose guest Hyper-V saved and restored every 5 to 25 minutes ended on a Broken PowerShell Direct
// session). Each lab call opens a fresh session, so a poll that fails is retried, never read as progress,
// and a marker written after the restore tells a guest reset under the case apart from a stalled load.
import { execFileSync } from "node:child_process"
import { randomUUID } from "node:crypto"
import { mkdirSync, writeFileSync, readFileSync } from "node:fs"
import os from "node:os"
import path from "node:path"
import { ROOT } from "../helpers/harness.mjs"

export const name = "personal-migration"
export const tier = "F"

// Recorded through the harness, so every read the ledger rests on is in the receipt.
const ls = async (ctx, dir) => (await ctx.run(GITP(), ["-C", dir, "ls-files"])).stdout.toString().trim().split("\n").filter(Boolean)
// Resolved when a variant runs, so importing the case (qa.mjs imports every case) never needs git
// or gh on a machine without them (found by adapter_ecosystem on the clean Ubuntu guest).
const which = (cmd) => execFileSync(process.platform === "win32" ? "where.exe" : "which", [cmd], { encoding: "utf8" }).split(/\r?\n/)[0].trim()
let git, gh
const GITP = () => (git ??= which("git"))
const GHP = () => (gh ??= which("gh"))
const snapshotDir = () => path.join(os.homedir(), ".agenv")

async function ledger(personal, snapshot) {
  const { parityLedger } = await import("../../src/profiles/parity.mjs")
  const { builtinRegistry } = await import("../../src/inventory.mjs")
  return parityLedger({ personal, snapshot, registry: await builtinRegistry() })
}

export async function happy(ctx) {
  const q = process.env.AGENV_PERSONAL_REPO
  if (!q) return ctx.inconclusive("AGENV_PERSONAL_REPO names no personal repository to compare")
  const s = snapshotDir()
  const sFiles = await ls(ctx, s)
  const L = await ledger(await ls(ctx, q), sFiles)
  writeFileSync(path.join(ROOT, ".omo", "evidence", "agenv-execution", "task-45", "parity.json"), JSON.stringify(L, null, 2) + "\n")
  ctx.check("every-path-classified", L.unexplained.length === 0 && L.rows.every((r) => r.status !== "missing" || r.gap), { totals: L.totals, unexplained: L.unexplained })
  const vis = (await ctx.run(GHP(), ["repo", "view", "LilMGenius/.agenv", "--json", "visibility", "--jq", ".visibility"], { env: process.env })).stdout.toString().trim()
  ctx.check("s-private", vis === "PRIVATE", vis)
  // S carries secrets only as its owner opted in, and only while GitHub reports it private.
  ctx.check("s-secrets-only-when-private", sFiles.length > 0 && (vis === "PRIVATE" || sFiles.every((f) => !f.startsWith("secrets/"))), { secrets: sFiles.filter((f) => f.startsWith("secrets/")).length, visibility: vis })
}

export async function failure(ctx) {
  const L = await ledger(["configs/acme-editor/settings.json", "configs/codex/config.toml"], ["configs/codex/config.toml"])
  const row = L.rows.find((r) => r.path === "configs/acme-editor/settings.json")
  ctx.check("unowned-path-reproduced", row?.status === "reproduced", row)
  ctx.check("unowned-path-named", row?.status === "missing" && row.adapter === null && /acme-editor/.test(row.gap), row)
  // A save without secret confirmation leaves every secrets/ entry out, an opted-in one included,
  // read from agenv save itself in a disposable home.
  const home = ctx.tmp("home")
  const dataRoot = ctx.tmp("data")
  mkdirSync(path.join(home, ".gnupg", "private-keys-v1.d"), { recursive: true })
  writeFileSync(path.join(home, ".gnupg", "private-keys-v1.d", "A.key"), "k")
  const profile = { files: [], dirs: [{ repo: "secrets/gpg/private-keys-v1.d", live: "{HOME}/.gnupg/private-keys-v1.d", keyMaterial: true }] }
  writeFileSync(path.join(dataRoot, "manifest.json"), JSON.stringify(profile))
  const r = await ctx.run(process.execPath, [path.join(ROOT, "bin", "agenv.mjs"), "save", "--data-root", dataRoot, "--state-root", ctx.tmp("state"), "--json"], { env: { ...process.env, HOME: home, USERPROFILE: home } })
  let saved = null
  let signIn = []
  try { const p = JSON.parse(r.stdout.toString()).preview; saved = p.changes.map((c) => c.path); signIn = p.authRequirements.map((a) => a.repo) } catch {}
  ctx.check("secrets-saved-without-confirmation", Boolean(saved?.some((f) => f.startsWith("secrets/"))), saved)
  ctx.check("secrets-left-out", Array.isArray(saved) && !saved.some((f) => f.startsWith("secrets/")) && signIn.includes("secrets/gpg/private-keys-v1.d"), { saved, signIn })
  ctx.expectFail(["unowned-path-reproduced", "secrets-saved-without-confirmation"])
}

export async function live(ctx, target) {
  if (target.variant === "failure") return ctx.inconclusive("the failure variant runs at tier F")
  const { pickGuest, restoreGuest, guestRun, lab } = await import("../helpers/lab.mjs")
  const { lockGuestWait } = await import("../adapters/guest-run.mjs")
  const guest = pickGuest(target.guest)
  if (!guest || guest.os !== "windows") return ctx.inconclusive("no registered Windows guest named " + target.guest)
  const rc = process.env.AGENV_RC_DIR
  if (!rc) return ctx.inconclusive("AGENV_RC_DIR names no release candidate")
  const lock = await lockGuestWait(guest.name, name)
  if (!lock.held) return ctx.inconclusive("another lab user held " + lock.file + " for the whole wait")
  try { await liveHeld(ctx, guest, rc, { restoreGuest, guestRun, lab }) } finally { lock.release() }
}

async function liveHeld(ctx, guest, rc, { restoreGuest, guestRun, lab }) {
  const stage = ctx.tmp("stage")
  const sTree = path.join(stage, "snapshot")
  mkdirSync(sTree, { recursive: true })
  execFileSync("git", ["-C", snapshotDir(), "archive", "--format=tar", "-o", path.join(stage, "s.tar"), "HEAD"])
  execFileSync("tar", ["-xf", path.join(stage, "s.tar"), "-C", sTree])
  ctx.check("staged-snapshot-head", true, { commit: execFileSync("git", ["-C", snapshotDir(), "rev-parse", "HEAD"], { encoding: "utf8" }).trim() })
  if (!(await restoreGuest(ctx, guest))) return
  const base = "C:\\agenv-run"
  for (const [src, dest] of [[path.join(rc, "win-x64", "agenv.exe"), base + "\\agenv.exe"], [sTree, base + "\\snapshot"]]) {
    const pushed = await lab(ctx, ["push", "--name", guest.name, "--src", src, "--dest", dest], { timeoutMs: 900_000 })
    ctx.check("pushed-" + path.basename(dest), pushed.record.exit === 0 && pushed.json?.dest === dest, pushed.json)
  }
  const PS = "C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe"
  // --param secrets=1 loads the snapshot's secrets/ entries too, as a restore of the person's own
  // machine would; the guest is disposable and restored from its base snapshot before the run.
  const secrets = ctx.params?.secrets ? ", '--include-secrets'" : ""
  const runner = ["param([string]$Out, [string]$Approve)", "$a = @('load', '--data-root', '" + base + "\\snapshot', '--json', '--state-root', '" + base + "\\state'" + secrets + ")", "if ($Approve) { $a += @('--approve', $Approve) }", "& '" + base + "\\agenv.exe' @a 1> \"$Out.json\" 2> \"$Out.err\"", "Set-Content -LiteralPath \"$Out.exit\" -Value $LASTEXITCODE"].join("\r\n")
  writeFileSync(path.join(stage, "run.ps1"), runner)
  await lab(ctx, ["push", "--name", guest.name, "--src", path.join(stage, "run.ps1"), "--dest", base + "\\run.ps1"])
  const ps = (t) => [PS, "-NoProfile", "-NonInteractive", "-EncodedCommand", Buffer.from(t, "utf16le").toString("base64")]
  const marker = base + "\\out\\run-" + randomUUID() + ".marker"
  await guestRun(ctx, guest, ps("New-Item -ItemType Directory -Force " + base + "\\out | Out-Null; Set-Content -LiteralPath '" + marker + "' -Value ok; 'ok'"))
  // The Hyper-V Default Switch's DNS proxy can stop answering after the host changes networks while
  // NAT keeps working (measured 2026-11-04: names failed, 1.1.1.1:443 connected). The disposable
  // guest then resolves through public resolvers, and the receipt says so.
  const dns = await guestRun(ctx, guest, ps("try { Resolve-DnsName nodejs.org -DnsOnly -QuickTimeout -ErrorAction Stop | Out-Null; 'default' } catch { Get-NetAdapter | Where-Object Status -eq 'Up' | Set-DnsClientServerAddress -ServerAddresses 1.1.1.1,8.8.8.8; try { Resolve-DnsName nodejs.org -DnsOnly -ErrorAction Stop | Out-Null; 'public' } catch { 'none' } }"))
  const resolver = (dns?.stdout ?? "").trim().split(/\r?\n/).pop()
  ctx.check("guest-resolves-names", resolver === "default" || resolver === "public", { resolver })
  const load = async (step, approve) => {
    const out = base + "\\out\\" + step
    const task = "agenv-migrate-" + step
    // The person's profile installs 61 winget packages, the Unity editor among them (measured
    // 2026-11-06: 36 minutes alone on the guest), so one load step may run for hours.
    const STEP_MS = 5 * 3_600_000
    await guestRun(ctx, guest, ps("$u = [Security.Principal.WindowsIdentity]::GetCurrent().Name; $arg = '-NoProfile -NonInteractive -ExecutionPolicy Bypass -File \"" + base + "\\run.ps1\" -Out \"" + out + "\"" + (approve ? " -Approve " + approve : "") + "'; Register-ScheduledTask -TaskName '" + task + "' -Action (New-ScheduledTaskAction -Execute '" + PS + "' -Argument $arg) -Settings (New-ScheduledTaskSettingsSet -Hidden -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -ExecutionTimeLimit (New-TimeSpan -Minutes " + (STEP_MS / 60_000 + 10) + ")) -Principal (New-ScheduledTaskPrincipal -UserId $u -LogonType Interactive -RunLevel Highest) -Force | Out-Null; Start-ScheduledTask -TaskName '" + task + "'; 'started'"))
    // Progress is the journal and the load's own run log growing. The executor adds a running line
    // every minute an action runs (heartbeatMs in src/executor.mjs) and ends any action at its own
    // deadline, and planning before the first line took about a minute, so a load that adds no line
    // for STALL_MS has stopped itself; it is stopped and the step it was on is recorded.
    const STALL_MS = 10 * 60_000
    const deadline = Date.now() + STEP_MS
    const logGlob = base + "\\state\\logs\\load-*.jsonl"
    const journal = base + "\\state\\journal\\operations.jsonl"
    let seen = null
    let grewAt = Date.now()
    let lostSince = null
    while (Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 15_000))
      const polled = await guestRun(ctx, guest, ps("if (-not (Test-Path -LiteralPath '" + marker + "')) { 'RESET' } elseif (Test-Path -LiteralPath '" + out + ".exit') { 'EXIT=' + (Get-Content -Raw -LiteralPath '" + out + ".exit').Trim(); Get-Content -Raw -LiteralPath '" + out + ".json' } else { $n = @(Get-Content -LiteralPath '" + journal + "' -ErrorAction SilentlyContinue).Count + @(Get-Content -Path '" + logGlob + "' -ErrorAction SilentlyContinue).Count; 'PENDING=' + $n }"))
      const said = polled?.exit === 0 ? String(polled.stdout ?? "") : ""
      // A poll that did not answer (a dropped or Broken session) is neither progress nor a stall;
      // the next lab call opens a new session, and ten minutes without any answer ends the step.
      if (!/^(RESET|EXIT=|PENDING=)/m.test(said)) {
        lostSince ??= Date.now()
        if (Date.now() - lostSince < 10 * 60_000) continue
        return { exit: null, json: null, stalled: { sessionLostMs: Date.now() - lostSince, lastError: String(polled?.stderr ?? polled?.error ?? "no answer").slice(-300) } }
      }
      lostSince = null
      if (/^RESET/m.test(said)) return { exit: null, json: null, stalled: { reset: "the guest lost the run marker, so something restored it under the case" } }
      const m = said.match(/EXIT=(\d+)/)
      if (!m) {
        const n = Number(said.match(/PENDING=(\d+)/)[1])
        if (n !== seen) { seen = n; grewAt = Date.now(); continue }
        if (Date.now() - grewAt < STALL_MS) continue
        const stalled = await guestRun(ctx, guest, ps("$l = @(Get-Content -Path '" + logGlob + "' -ErrorAction SilentlyContinue | ForEach-Object { $_ | ConvertFrom-Json }); $ended = @($l | Where-Object type -eq 'end' | ForEach-Object actionId); $l | Where-Object { $_.type -eq 'start' -and $ended -notcontains $_.actionId } | ForEach-Object { 'OPEN ' + $_.adapterId + ' ' + $_.operation + ' since ' + $_.at }; Get-CimInstance Win32_Process | Where-Object { $_.CreationDate -gt (Get-Date).AddHours(-3) -and $_.Name -notmatch '^(svchost|WmiPrvSE|conhost)\\.exe$' } | ForEach-Object { 'PROC ' + $_.ProcessId + ' ' + $_.ParentProcessId + ' ' + $_.Name }; Stop-ScheduledTask -TaskName '" + task + "' -ErrorAction SilentlyContinue; Get-Process agenv -ErrorAction SilentlyContinue | Stop-Process -Force; 'stopped'"))
        return { exit: null, json: null, stalled: { quietMs: Date.now() - grewAt, lines: seen, report: (stalled?.stdout ?? "").trim().split(/\r?\n/) } }
      }
      let json = null
      try { json = JSON.parse(polled.stdout.slice(polled.stdout.indexOf("{"))) } catch {}
      return { exit: Number(m[1]), json }
    }
    return { exit: null, json: null }
  }
  const plan = await load("plan")
  ctx.check("guest-plan", plan.exit === 3 && (plan.json?.plan?.actions?.length ?? 0) > 0, { exit: plan.exit, actions: plan.json?.plan?.actions?.map((a) => a.operation + " " + a.target + (a.blocked ? " [blocked " + a.blocked.code + "]" : "")) })
  const applied = await load("apply", plan.json?.plan?.digest ?? "0".repeat(64))
  ctx.check("guest-load-finished", applied.exit !== null, applied.stalled ?? null)
  if (applied.exit === null) return
  // Every saved settings file must be written; a tool action that did not complete must carry the
  // gap that blocked it (blocked in the plan), never fail on its own.
  const results = applied.json?.results ?? []
  const blockedIds = new Set((plan.json?.plan?.actions ?? []).filter((a) => a.blocked || a.requires === "blocked").map((a) => a.actionId))
  const adapterOf = new Map((plan.json?.plan?.actions ?? []).map((a) => [a.actionId, a.adapterId]))
  const files = results.filter((r) => adapterOf.get(r.actionId) === "files")
  ctx.check("guest-files-reproduced", files.length > 0 && files.every((r) => r.status === "changed"), { files: files.length, failed: files.filter((r) => r.status !== "changed").map((r) => r.summary) })
  // upstream-manifest: a package manager's own manifest is broken upstream (src/lists.mjs gapExits).
  const unexplained = results.filter((r) => !["changed", "satisfied"].includes(r.status) && !blockedIds.has(r.actionId) && !/^(blocked-behind|no-install-adapter|version-unavailable|missing-manager|bad-route|upstream-manifest)/.test(r.summary ?? ""))
  ctx.check("guest-misses-carry-a-gap", unexplained.length === 0, { unexplained: unexplained.map((r) => r.status + ": " + r.summary), blocked: results.filter((r) => blockedIds.has(r.actionId)).map((r) => r.summary) })
  // With secrets, every signing key the profile names must be a secret key in the gpg git signs with,
  // read from the guest keyring itself rather than from the load's own report.
  const profile = JSON.parse(readFileSync(path.join(snapshotDir(), "manifest.json"), "utf8"))
  const profileFiles = profile.files ?? []
  const keys = ctx.params?.secrets ? profile.signingKeys?.keys ?? [] : []
  if (keys.length) {
    const gpg = String(profile.git?.gpgProgram?.windows ?? "gpg").replaceAll("/", "\\")
    const listed = await guestRun(ctx, guest, ps("& '" + gpg + "' --batch --with-colons --list-secret-keys " + keys.join(" ") + " 2>$null | Where-Object { $_ -match '^(sec|fpr):' }; 'signingkey=' + (& git config --global user.signingkey)"))
    const out = String(listed?.stdout ?? "")
    const fprs = [...out.matchAll(/^fpr:(?:[^:]*:){8}([0-9A-F]{40}):/gm)].map((m) => m[1])
    ctx.check("guest-signing-keys-listed", keys.every((k) => fprs.includes(k.toUpperCase())), { keys, listed: fprs, signingkey: out.match(/signingkey=(\S*)/)?.[1] ?? null })
  }
  const again = await load("again")
  // The second load re-plans only what is still blocked; every file and every completed tool is done.
  const left = (again.json?.plan?.actions ?? []).filter((a) => !a.blocked)
  // A settings file the second load plans again is compared with the snapshot in the guest, and the receipt
  // names the JSON paths that differ (never their values), so the next fix starts from the cause.
  const differs = {}
  for (const a of left.filter((x) => x.adapterId === "files")) {
    const entry = profileFiles.find((x) => x.repo === a.target)
    if (!entry) continue
    const live = entry.live.replace("{HOME}", "$env:USERPROFILE").replaceAll("/", "\\")
    const got = await guestRun(ctx, guest, ps("$env:USERPROFILE; if (Test-Path -LiteralPath \"" + live + "\") { [Convert]::ToBase64String([IO.File]::ReadAllBytes(\"" + live + "\")) }"))
    const [home, b64] = String(got?.stdout ?? "").trim().split(/\r?\n/)
    const { fromPortable } = await import("../../src/portable.mjs")
    const saved = fromPortable(readFileSync(path.join(snapshotDir(), entry.repo), "utf8"), home.trim())
    differs[a.target] = jsonPaths(saved, b64 ? Buffer.from(b64, "base64").toString("utf8") : null)
  }
  ctx.check("guest-second-load-only-gaps", left.every((a) => a.adapterId !== "files"), { left: left.map((a) => a.operation + " " + a.target), differs })
}

// The JSON paths where two settings texts differ, at most 40: arrays of objects are matched by guid, id or
// name, so an entry an app added reads as added rather than as every later index changing.
export function jsonPaths(savedText, liveText) {
  if (liveText === null) return ["(live file missing)"]
  let a, b
  try { a = JSON.parse(savedText); b = JSON.parse(liveText) } catch { return ["(not JSON)"] }
  const out = []
  const key = (e) => (e && typeof e === "object" ? e.guid ?? e.id ?? e.name ?? null : null)
  const walk = (x, y, p) => {
    if (out.length >= 40 || JSON.stringify(x) === JSON.stringify(y)) return
    if (Array.isArray(x) && Array.isArray(y)) {
      if (x.every(key) && y.every(key)) {
        const xm = new Map(x.map((e) => [key(e), e])), ym = new Map(y.map((e) => [key(e), e]))
        for (const [k, v] of ym) if (!xm.has(k)) out.push(p + "[" + k + "] added")
        for (const [k, v] of xm) if (!ym.has(k)) out.push(p + "[" + k + "] removed"); else walk(v, ym.get(k), p + "[" + k + "]")
        if (out.length < 40 && [...xm.keys()].filter((k) => ym.has(k)).join() !== [...ym.keys()].filter((k) => xm.has(k)).join()) out.push(p + " reordered")
      } else out.push(p + " array changed (" + x.length + " -> " + y.length + ")")
      return
    }
    if (x && y && typeof x === "object" && typeof y === "object") {
      for (const k of new Set([...Object.keys(x), ...Object.keys(y)])) {
        if (!(k in y)) out.push(p + "." + k + " removed"); else if (!(k in x)) out.push(p + "." + k + " added"); else walk(x[k], y[k], p + "." + k)
      }
      return
    }
    out.push(p + " changed (" + typeof x + " -> " + typeof y + ")")
  }
  walk(a, b, "$")
  return out
}
