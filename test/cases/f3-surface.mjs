// Final wave F3: real-surface QA of agenv as a person gets it, the native release-candidate binary,
// run from outside any checkout with its own home, state and catalog. Every CLI journey (init, save
// preview and approve, load, catalog, adopt, follow, contribute) and its refusals (a stale or
// forged approval, a tampered profile revision, a missing tool) is a check on exit code and on the
// files it leaves; then the window is driven in a real browser over every screen at 320, 375, 768,
// 1024, 1440 and 1920 px in light and dark, each capture a JPEG with its long side at most 1600 and
// listed for a person to look at. --param binary=<exe> uses a given candidate; otherwise one is built.
import { spawn, spawnSync } from "node:child_process"
import { createHash } from "node:crypto"
import { appendFileSync, existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs"
import http from "node:http"
import os from "node:os"
import path from "node:path"
import { ROOT } from "../helpers/harness.mjs"
import { findBrowser, launchBrowser } from "../helpers/browser.mjs"
import { hostTarget } from "../../scripts/build-native.mjs"

export const name = "f3-surface"
export const tier = "F"

const WIDTHS = [320, 375, 768, 1024, 1440, 1920]
const SCREENS = ["This machine", "Recommended", "Save", "Load", "Profiles", "Contributions", "History"]
const PROFILE_ID = "sample-setup"
const json = (t) => { try { return JSON.parse(t) } catch { return null } }
const put = (root, rel, text) => { mkdirSync(path.dirname(path.join(root, rel)), { recursive: true }); writeFileSync(path.join(root, rel), text) }
const digestTree = (root) => { const h = createHash("sha256"); const walk = (d) => { if (!existsSync(d)) return; for (const e of readdirSync(d, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) { const f = path.join(d, e.name); h.update(path.relative(root, f)); if (e.isDirectory()) walk(f); else h.update(readFileSync(f)) } }; walk(root); return h.digest("hex") }

async function binary(ctx) {
  if (ctx.params.binary) return path.resolve(ctx.params.binary)
  const out = ctx.tmp("rc")
  const r = await ctx.run(process.execPath, [path.join(ROOT, "scripts", "release-candidate.mjs"), "assemble", "--out", out, "--targets", hostTarget(), "--downloads", process.env.AGENV_NODE_DOWNLOADS ?? path.join(os.tmpdir(), "agenv-node-dist")], { timeoutMs: 900_000, expectExit: "any", inheritHome: true })
  const o = json(r.stdout.toString("utf8"))
  if (o?.status !== "assembled") { ctx.inconclusive("candidate not assembled: " + JSON.stringify(o?.blocked ?? o?.problems ?? r.stderr.toString().slice(-300))); return null }
  return path.join(o.dir, o.artifacts.find((a) => a.startsWith(hostTarget() + "/")))
}

async function publishProfile(dir, permissions) {
  const { indexEntry } = await import("../../src/profiles/catalog.mjs")
  const { profileBytes } = await import("../../src/profiles/export.mjs")
  const { loadSupport } = await import("../../src/inventory.mjs")
  const here = { win32: "windows", darwin: "macos", linux: "linux" }[process.platform]
  const profile = { schemaVersion: 1, kind: "public-profile", id: PROFILE_ID, creator: "sample", authorshipKind: "original", license: "MIT", intendedWorkflow: "A disposable profile for the final surface check.", platforms: [{ os: here, arch: process.arch === "arm64" ? "arm64" : "x64" }], tools: [], settings: {}, permissions, collectionWindow: { maxAgeDays: 30 } }
  const bytes = Buffer.from(profileBytes(profile))
  put(dir, PROFILE_ID + "/profile.json", bytes)
  writeFileSync(path.join(dir, "index.json"), JSON.stringify({ schemaVersion: 1, profiles: [indexEntry({ profile, bytes, rel: PROFILE_ID + "/profile.json", creatorApproved: true, support: loadSupport() })] }))
}

function world(ctx) {
  const root = ctx.tmp("world")
  const home = path.join(root, "home"); const data = path.join(root, "data"); const state = path.join(root, "state"); const catalog = path.join(root, "catalog"); const cwd = path.join(root, "cwd")
  for (const d of [home, cwd]) mkdirSync(d, { recursive: true })
  put(data, "manifest.json", JSON.stringify({ files: [{ repo: "configs/tool/settings.json", live: "{HOME}/.tool/settings.json", rewritePaths: true }], dirs: [], tools: [] }))
  put(data, "configs/tool/settings.json", '{"cache":"{{HOME_FS}}/.tool/cache"}')
  put(home, ".tool/settings.json", '{"cache":"old"}')
  const env = { ...ctx.env(), HOME: home, USERPROFILE: home, AGENV_STATE_ROOT: state, AGENV_CATALOG_ROOT: catalog, AGENV_NATIVE_CACHE: path.join(root, "native") }
  delete env.AGENV_DATA_ROOT
  if (process.platform === "win32") { env.APPDATA = path.join(home, "AppData", "Roaming"); env.LOCALAPPDATA = path.join(home, "AppData", "Local") }
  return { root, home, data, state, catalog, cwd, env }
}

export async function happy(ctx) {
  const exe = await binary(ctx)
  if (!exe) return
  const w = world(ctx)
  await publishProfile(w.catalog, ["network"])
  const agenv = async (args, expect) => {
    const r = await ctx.run(exe, [...args, "--json"], { cwd: w.cwd, env: w.env, timeoutMs: 180_000, expectExit: "any" })
    const out = json(r.stdout.toString("utf8")) ?? json(r.stderr.toString("utf8"))
    return { exit: r.record.exit, out, ok: expect === undefined || r.record.exit === expect }
  }
  const verdicts = []
  const item = (id, ok, detail) => { ctx.check(id, ok, detail); verdicts.push({ id, ok, detail }) }

  const info = await ctx.run(exe, ["--native-info"], { cwd: w.cwd, env: w.env })
  const ni = json(info.stdout.toString())
  item("binary-runs-checkout-free", ni?.verified === true && !String(ni?.applicationRoot).startsWith(ROOT), { commit: ni?.commit, runtime: ni?.runtime })

  const fresh = path.join(w.root, "fresh")
  const init = await agenv(["init", "--data-root", fresh], 0)
  item("init-creates-profile", init.ok && existsSync(path.join(fresh, "manifest.json")), { exit: init.exit })
  const initAgain = await agenv(["init", "--data-root", fresh], 0)
  item("init-second-run-noop", initAgain.ok && initAgain.out?.status === "satisfied", { status: initAgain.out?.status })

  const plan = await agenv(["load", "--data-root", w.data], 3)
  const refusedBefore = digestTree(w.home) + digestTree(w.state)
  const forged = await agenv(["load", "--data-root", w.data, "--approve", "0".repeat(64)], 3)
  item("load-refuses-forged-approval", forged.ok && digestTree(w.home) + digestTree(w.state) === refusedBefore, { exit: forged.exit })
  const loaded = await agenv(["load", "--data-root", w.data, "--approve", plan.out?.plan?.digest ?? "none"], 0)
  item("load-applies-approved-plan", loaded.ok && readFileSync(path.join(w.home, ".tool", "settings.json"), "utf8").includes(".tool/cache"), { exit: loaded.exit })
  const noop = await agenv(["load", "--data-root", w.data], 0)
  item("load-second-run-noop", noop.ok && noop.out?.plan?.actions?.length === 0, { exit: noop.exit })

  writeFileSync(path.join(w.home, ".tool", "settings.json"), JSON.stringify({ cache: "x", theme: "dark" }))
  const preview = await agenv(["save", "--data-root", w.data], 3)
  const dataBefore = digestTree(w.data)
  const staleSave = await agenv(["save", "--data-root", w.data, "--approve", "f".repeat(64)], 3)
  item("save-refuses-stale-preview", staleSave.ok && digestTree(w.data) === dataBefore, { exit: staleSave.exit })
  const saved = await agenv(["save", "--data-root", w.data, "--approve", preview.out?.preview?.digest ?? "none"], 0)
  item("save-writes-approved-preview", saved.ok && readFileSync(path.join(w.data, "configs", "tool", "settings.json"), "utf8").includes("dark"), { exit: saved.exit })

  const cat = await agenv(["catalog"], 0)
  item("catalog-lists-profile", cat.ok && cat.out?.entries?.some((e) => e.id === PROFILE_ID), { exit: cat.exit })
  const adoptPlan = await agenv(["adopt", "--profile", PROFILE_ID], 3)
  const adoptForged = await agenv(["adopt", "--profile", PROFILE_ID, "--approve", "0".repeat(64)], 3)
  item("adopt-refuses-forged-approval", adoptForged.ok, { exit: adoptForged.exit })
  const adopted = await agenv(["adopt", "--profile", PROFILE_ID, "--approve", adoptPlan.out?.plan?.digest ?? "none"], 0)
  item("adopt-applies", adopted.ok, { exit: adopted.exit })
  const current = await agenv(["follow", "--profile", PROFILE_ID], 0)
  item("follow-current", current.ok && current.out?.follow?.status === "current", { status: current.out?.follow?.status })
  await publishProfile(w.catalog, ["network", "elevate"])
  const update = await agenv(["follow", "--profile", PROFILE_ID], 3)
  item("follow-update-needs-consent-for-new-permission", update.ok && update.out?.follow?.diff?.permissions?.added?.includes("elevate"), { exit: update.exit })
  const revFile = path.join(w.catalog, PROFILE_ID, "profile.json")
  const revBytes = readFileSync(revFile)
  appendFileSync(revFile, " ")
  const tampered = await agenv(["follow", "--profile", PROFILE_ID])
  item("follow-refuses-tampered-revision", tampered.exit !== 0 && tampered.exit !== 3 && /digest|tamper|mismatch/i.test(JSON.stringify(tampered.out)), { exit: tampered.exit, error: tampered.out?.error ?? tampered.out?.lines?.[0] })
  writeFileSync(revFile, revBytes)
  const applied = await agenv(["follow", "--profile", PROFILE_ID, "--approve", update.out?.plan?.digest ?? "none"], 0)
  item("follow-applies-approved-update", applied.ok, { exit: applied.exit })

  const draft = await agenv(["contribute", "--adapter", "git", "--os", "linux", "--operation", "uninstall", "--kind", "gap", "--summary", "uninstall has no route"], 0)
  // A written draft is done and exits 0 (8ad02d0, the plan's contribution-preview journey); only
  // --send with the exact preview sends it.
  item("contribute-drafts-without-sending", draft.ok && Boolean(draft.out?.draft?.preview), { exit: draft.exit })
  const sendStale = await agenv(["contribute", "--send", draft.out?.draft?.id ?? "c-0000000000000000", "--approve", "0".repeat(64)], 3)
  item("contribute-refuses-stale-preview", sendStale.ok, { exit: sendStale.exit })
  const withdrawn = await agenv(["contribute", "--withdraw", draft.out?.draft?.id ?? "c-0000000000000000"], 0)
  item("contribute-withdraws", withdrawn.ok, { exit: withdrawn.exit })

  const missingData = path.join(w.root, "missing-tool"); put(missingData, "manifest.json", JSON.stringify({ files: [], dirs: [], tools: [{ id: "gh", version: "9.9.9" }] }))
  const bareEnv = { ...w.env }; for (const k of Object.keys(bareEnv)) if (k.toUpperCase() === "PATH") delete bareEnv[k]
  bareEnv.PATH = process.platform === "win32" ? path.join(process.env.SystemRoot ?? "C:\\Windows", "System32") : ctx.tmp("empty-bin")
  const doc = await ctx.run(exe, ["doctor", "--data-root", missingData, "--json"], { cwd: w.cwd, env: bareEnv, expectExit: "any" })
  const gh = json(doc.stdout.toString())?.inventory?.tools?.find((t) => t.id === "gh")
  item("doctor-names-missing-tool", gh?.installed === false, { exit: doc.record.exit, gh: gh && { installed: gh.installed } })

  await window(ctx, exe, w, item)
  writeFileSync(path.join(ctx.params.out ? path.resolve(ctx.params.out) : ctx.tmp("out"), "verdicts.json"), JSON.stringify({ binary: { path: exe, commit: ni?.commit }, verdicts }, null, 2))
}

async function window(ctx, exe, w, item) {
  const browserExe = findBrowser()
  if (!browserExe) return ctx.inconclusive("no Chrome or Edge to drive the window")
  const shots = ctx.params.out ? path.join(path.resolve(ctx.params.out), "shots") : ctx.tmp("shots")
  mkdirSync(shots, { recursive: true })
  const env = { ...w.env }
  const child = spawn(exe, ["ui", "--data-root", w.data, "--no-open"], { cwd: w.cwd, env, stdio: ["ignore", "pipe", "pipe"], windowsHide: true })
  let out = ""
  child.stdout.on("data", (b) => { out += b })
  const deadline = Date.now() + 60_000
  let m = null
  while (!(m = out.match(/running at (http:\/\/127\.0\.0\.1:\d+\/#token=[A-Za-z0-9_-]{43})/)) && Date.now() < deadline) await new Promise((r) => setTimeout(r, 100))
  item("window-server-starts-from-binary", Boolean(m), { tail: m ? "running" : out.slice(-300) })
  if (!m) { child.kill(); return }
  let b
  try {
    b = await launchBrowser(ctx, browserExe)
    const captures = []
    for (const scheme of ["light", "dark"]) {
      await b.colorScheme(scheme)
      await b.viewport(1280, 900)
      await b.goto(m[1])
      await b.waitFor("document.querySelector('main h1')?.textContent === 'This machine'")
      for (const screen of SCREENS) {
        await b.evaluate("(() => { const el = [...document.querySelectorAll('nav button')].find((x) => x.textContent.trim() === " + JSON.stringify(screen) + "); el?.click(); return true })()")
        await b.waitFor("document.querySelector('main h1')?.textContent === " + JSON.stringify(screen) + " && !document.querySelector('main [role=status]')?.textContent.startsWith('Reading')")
        for (const width of WIDTHS) {
          await b.viewport(width, width <= 400 ? 800 : 900)
          await new Promise((r) => setTimeout(r, 120))
          const fit = await b.evaluate("({ scroll: document.documentElement.scrollWidth, client: document.documentElement.clientWidth, alerts: [...document.querySelectorAll('[role=alert]')].map((e) => e.textContent) })")
          const file = path.join(shots, screen.toLowerCase().replace(/ /g, "-") + "-" + scheme + "-" + width + ".jpg")
          const shot = await b.capture(file)
          captures.push({ screen, scheme, width, file: path.basename(file), image: [shot.width, shot.height], fits: fit.scroll <= fit.client, alerts: fit.alerts })
        }
      }
    }
    item("window-every-capture-fits-and-is-capped", captures.length === SCREENS.length * WIDTHS.length * 2 && captures.every((c) => c.fits && Math.max(...c.image) <= 1600), { captures: captures.length, overflowing: captures.filter((c) => !c.fits).map((c) => c.file), oversize: captures.filter((c) => Math.max(...c.image) > 1600).map((c) => c.file) })
    item("window-no-unexpected-alerts", captures.every((c) => c.alerts.length === 0), { alerts: captures.filter((c) => c.alerts.length).map((c) => c.file + ": " + c.alerts.join(" | ")) })
    item("window-no-page-errors", b.events.length === 0, b.events.slice(0, 5).map((e) => e.params?.entry?.text ?? e.params?.exceptionDetails?.text ?? e.method))
    writeFileSync(path.join(shots, "captures.json"), JSON.stringify(captures, null, 2))
  } finally {
    b?.close()
    if (process.platform === "win32") spawnSync(path.join(process.env.SystemRoot ?? "C:\\Windows", "System32", "taskkill.exe"), ["/PID", String(child.pid), "/T", "/F"], { stdio: "ignore", windowsHide: true })
    else child.kill()
  }
}

export async function failure(ctx) {
  const exe = await binary(ctx)
  if (!exe) return
  ctx.expectFail(["tampered-binary-runs"])
  const copy = path.join(ctx.tmp("tampered"), path.basename(exe))
  writeFileSync(copy, Buffer.concat([readFileSync(exe)]))
  const w = world(ctx)
  const first = await ctx.run(copy, ["--native-info"], { env: w.env, expectExit: "any" })
  const root = json(first.stdout.toString())?.applicationRoot
  if (root) appendFileSync(path.join(root, "src", "runtime.mjs"), "\n// changed\n")
  const again = await ctx.run(copy, ["--help"], { env: w.env, expectExit: "any" })
  ctx.check("tampered-payload-refused", again.record.exit === 5 && again.stderr.toString().includes("src/runtime.mjs"), { exit: again.record.exit })
  ctx.check("tampered-binary-runs", again.record.exit === 0, { exit: again.record.exit })
}
