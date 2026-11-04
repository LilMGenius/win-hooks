#!/usr/bin/env node
// Assembles a checkout-free release candidate (task 39) into a local folder only: the native agenv
// binaries scripts/build-native.mjs makes from HEAD (their payload carries ui/dist, so the window
// ships too), the third-party notices they embed, a manifest naming the commit, runtime and every
// file's sha256, and a SHA256SUMS in sha256sum's format. Nothing here tags, uploads or publishes.
//   node scripts/release-candidate.mjs assemble --out <dir> [--ref <commit>] [--targets win-x64,linux-x64,darwin-arm64] [--downloads <dir>] [--desktop <dir>]
// A person installs from the folder with its install.ps1 (Windows PowerShell) or install.sh (sh),
// which need no Node: they check SHA256SUMS before writing anything.
//   node scripts/release-candidate.mjs verify --dir <candidate dir> [--smoke]
// verify recomputes every digest before anything else and fails on a changed, missing or unlisted
// file; --smoke then starts this host's binary, reads --native-info and loads the window's page.
import { execFileSync, spawn } from "node:child_process"
import { createHash } from "node:crypto"
import { copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs"
import os from "node:os"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { parseArgs } from "node:util"
import { build, extractMember, hostTarget, rerunUnderPinned } from "./build-native.mjs"

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..")
const SCHEMA = "agenv-release-candidate/1"
const sha256 = (b) => createHash("sha256").update(b).digest("hex")
const LISTS = new Set(["SHA256SUMS", "manifest.json"])

export const sumsText = (files) => files.map((f) => f.sha256 + "  " + f.file).join("\n") + "\n"

function walk(dir, rel = "") {
  return readdirSync(path.join(dir, rel), { withFileTypes: true }).flatMap((e) => {
    const r = rel ? rel + "/" + e.name : e.name
    return e.isDirectory() ? walk(dir, r) : [r]
  })
}

export function verifyCandidate(dir) {
  const problems = []
  let manifest = null
  try { manifest = JSON.parse(readFileSync(path.join(dir, "manifest.json"), "utf8")) } catch { problems.push("manifest.json: missing or not JSON") }
  const sums = existsSync(path.join(dir, "SHA256SUMS")) ? readFileSync(path.join(dir, "SHA256SUMS"), "utf8") : null
  if (sums === null) problems.push("SHA256SUMS: missing")
  if (!manifest) return { problems }
  if (manifest.schema !== SCHEMA) problems.push("manifest.json: schema is not " + SCHEMA)
  const listed = manifest.artifacts ?? []
  if (sums !== null && sums !== sumsText(listed)) problems.push("SHA256SUMS and manifest.json disagree")
  for (const { file, sha256: expected } of listed) {
    const abs = path.join(dir, file)
    if (!existsSync(abs)) { problems.push(file + ": missing"); continue }
    const actual = sha256(readFileSync(abs))
    if (actual !== expected) problems.push(file + ": sha256 " + actual + ", manifest says " + expected)
  }
  const names = new Set(listed.map((f) => f.file))
  for (const f of walk(dir)) if (!LISTS.has(f) && !names.has(f)) problems.push(f + ": not listed in manifest.json")
  return { problems, manifest }
}

// Licenses of what the binaries embed: the Node runtime and each production dependency.
function notices(sea, downloads) {
  const parts = []
  const t = sea.targets[hostTarget()] ?? Object.values(sea.targets)[0]
  const archive = path.join(downloads, t.archive)
  if (existsSync(archive)) {
    const lic = extractMember(archive, t.member.split("/")[0] + "/LICENSE", path.join(downloads, "extracted"))
    parts.push("== Node.js " + sea.runtime + " (" + sea.distBase + ")\n\n" + readFileSync(lic, "utf8"))
  } else parts.push("== Node.js " + sea.runtime + ": license file not found in " + archive)
  const lock = JSON.parse(readFileSync(path.join(ROOT, "package-lock.json"), "utf8"))
  for (const [key, meta] of Object.entries(lock.packages ?? {})) {
    if (!key || meta.dev || meta.optional) continue
    const dir = path.join(ROOT, key)
    const lic = existsSync(dir) ? readdirSync(dir).find((f) => /^(licen[cs]e|copying)(\.|$)/i.test(f)) : null
    parts.push("== " + key.replace(/^node_modules\//, "") + " " + (meta.version ?? "") + " (" + (meta.license ?? "license not declared") + ")\n\n" + (lic ? readFileSync(path.join(dir, lic), "utf8") : "No license file is shipped in the package; its declared license is " + (meta.license ?? "none") + "."))
  }
  return parts.join("\n\n")
}

// The PC window (desktop/, Tauri v2) is built per target outside this script, since the Linux one
// builds in the Ubuntu guest against WebKitGTK: --desktop <dir> holds <target>/agenv-desktop[.exe].
// Each binary found joins the candidate beside that target's agenv; a target without one is listed
// as blocked with the reason, and nothing else changes.
const DESKTOP = { "win-x64": "agenv-desktop.exe", "linux-x64": "agenv-desktop" }
const DESKTOP_PREREQUISITES = { "linux-x64": [{ id: "libwebkit2gtk-4.1-0", library: "libwebkit2gtk-4.1.so.0", reason: "the window draws with the system WebKitGTK, which Ubuntu desktop images ship and server images do not", install: { apt: "libwebkit2gtk-4.1-0", dnf: "webkit2gtk4.1" } }] }

// Licenses of the crates the window binaries link, read from cargo's own metadata for desktop/
// (every platform's dependencies, so one list covers both targets).
function desktopNotices() {
  let meta
  try { meta = JSON.parse(execFileSync("cargo", ["metadata", "--locked", "--offline", "--format-version", "1", "--manifest-path", path.join(ROOT, "desktop", "Cargo.toml")], { encoding: "utf8", maxBuffer: 1 << 28 })) } catch (e) { return "== agenv-desktop crates: cargo metadata failed (" + e.message.split("\n")[0] + "); run cargo fetch --manifest-path desktop/Cargo.toml" }
  return meta.packages.filter((k) => k.source).sort((a, b) => a.name.localeCompare(b.name) || a.version.localeCompare(b.version)).map((k) => {
    const dir = path.dirname(k.manifest_path)
    const files = readdirSync(dir).filter((f) => /^(licen[cs]e|copying|notice)/i.test(f)).sort()
    const body = files.length ? files.map((f) => readFileSync(path.join(dir, f), "utf8")).join("\n") : "No license file is shipped in the crate; its declared license is " + (k.license ?? k.license_file ?? "none") + "."
    return "== crate " + k.name + " " + k.version + " (" + (k.license ?? "license file " + k.license_file) + ")\n\n" + body
  }).join("\n\n")
}

export async function assemble({ out, targets, downloads, ref = "HEAD", desktop = null }) {
  const sea = JSON.parse(readFileSync(path.join(ROOT, "packaging", "sea.json"), "utf8"))
  const work = path.join(out, ".work")
  const built = []
  const blocked = []
  for (const target of targets) {
    const r = await build({ out: work, target, downloads, ref })
    if (r.status === "built") built.push(r); else blocked.push({ target, reason: r.reason })
  }
  if (!built.length) return { status: "blocked", blocked }
  const commit = built[0].commit
  const dir = path.join(out, "rc-" + commit.slice(0, 12))
  rmSync(dir, { recursive: true, force: true })
  mkdirSync(dir, { recursive: true })
  const files = []
  for (const r of built) {
    const rel = r.target + "/" + path.basename(r.output)
    mkdirSync(path.join(dir, r.target), { recursive: true })
    copyFileSync(r.output, path.join(dir, rel))
    files.push({ file: rel, sha256: sha256(readFileSync(path.join(dir, rel))), bytes: r.bytes, target: r.target, payloadDigest: r.payloadDigest, prerequisites: r.prerequisites, osPrerequisites: r.osPrerequisites })
  }
  const shells = []
  for (const r of built) {
    const name = DESKTOP[r.target]
    const src = desktop && name ? path.join(desktop, r.target, name) : null
    if (!src || !existsSync(src)) { if (name) blocked.push({ target: r.target, component: "desktop", reason: desktop ? "no " + r.target + "/" + name + " in " + desktop : "no --desktop folder was given" }); continue }
    const rel = r.target + "/" + name
    copyFileSync(src, path.join(dir, rel))
    const bytes = readFileSync(path.join(dir, rel))
    files.push({ file: rel, sha256: sha256(bytes), bytes: bytes.length, target: r.target, component: "desktop", osPrerequisites: DESKTOP_PREREQUISITES[r.target] ?? [] })
    shells.push(r.target)
  }
  // Code signing needs a paid certificate; until one exists the window binaries ship unsigned, so
  // SmartScreen and Gatekeeper may warn, and the candidate says so.
  if (shells.length) blocked.push({ component: "code-signing", reason: "the window binaries are unsigned: code signing needs a paid certificate, which is the founder's spend to decide" })
  writeFileSync(path.join(dir, "THIRD-PARTY-NOTICES.txt"), notices(sea, downloads) + (shells.length ? "\n\n" + desktopNotices() : ""))
  files.push({ file: "THIRD-PARTY-NOTICES.txt", sha256: sha256(readFileSync(path.join(dir, "THIRD-PARTY-NOTICES.txt"))) })
  // The installers are always the current ones (HEAD), so a candidate of an older commit installs the
  // same way; the manifest names the commit they came from.
  const installerCommit = execFileSync("git", ["-C", ROOT, "rev-parse", "HEAD"]).toString().trim()
  for (const [name, target] of [["install.ps1", "win-x64"], ["install.sh", "linux-x64"]]) {
    if (!built.some((b) => b.target === target)) continue
    const bytes = execFileSync("git", ["-C", ROOT, "show", installerCommit + ":packaging/" + name])
    writeFileSync(path.join(dir, name), bytes)
    files.push({ file: name, sha256: sha256(bytes) })
  }
  // Each target's agenv comes before its window binary, so a reader taking the first file of a target
  // gets the engine.
  files.sort((a, b) => (a.component ? 1 : 0) - (b.component ? 1 : 0) || a.file.localeCompare(b.file))
  const manifest = { schema: SCHEMA, commit, installerCommit, runtime: sea.runtime, createdAt: new Date().toISOString(), published: false, artifacts: files, blocked }
  writeFileSync(path.join(dir, "manifest.json"), JSON.stringify(manifest, null, 2) + "\n")
  writeFileSync(path.join(dir, "SHA256SUMS"), sumsText(files))
  rmSync(work, { recursive: true, force: true })
  const check = verifyCandidate(dir)
  return { status: check.problems.length ? "failed" : "assembled", dir, commit, artifacts: files.map((f) => f.file), blocked, problems: check.problems }
}

function launch(exe, args, env, untilMatch) {
  return new Promise((resolve) => {
    const child = spawn(exe, args, { env, stdio: ["ignore", "pipe", "pipe"], windowsHide: true })
    let out = ""
    const done = (v) => { clearTimeout(timer); resolve({ ...v, child }) }
    const timer = setTimeout(() => done({ timedOut: true, out }), 60_000)
    child.stdout.on("data", (b) => { out += b; const m = untilMatch && out.match(untilMatch); if (m) done({ match: m, out }) })
    child.stderr.on("data", (b) => { out += b })
    child.on("close", (code) => done({ exit: code, out }))
  })
}

export async function smoke(dir) {
  const target = hostTarget()
  const art = JSON.parse(readFileSync(path.join(dir, "manifest.json"), "utf8")).artifacts.find((a) => a.target === target && !a.component)
  if (!art) return { status: "blocked", reason: "the candidate holds no binary for this host (" + target + ")" }
  const exe = path.join(dir, art.file)
  const scratch = path.join(os.tmpdir(), "agenv-rc-smoke-" + process.pid)
  const env = { ...process.env, AGENV_NATIVE_CACHE: path.join(scratch, "cache"), AGENV_STATE_ROOT: path.join(scratch, "state") }
  try {
    const info = await launch(exe, ["--native-info"], env)
    let parsed = null
    try { parsed = JSON.parse(info.out) } catch {}
    const ui = await launch(exe, ["ui", "--no-open"], env, /running at (http:\/\/127\.0\.0\.1:\d+)\/#token=/)
    let page = null
    if (ui.match) {
      const res = await fetch(ui.match[1] + "/")
      const body = await res.text()
      page = { status: res.status, html: /<title>agenv<\/title>/.test(body), csp: Boolean(res.headers.get("content-security-policy")) }
    }
    ui.child.kill()
    const ok = info.exit === 0 && parsed?.verified === true && parsed?.payloadDigest === art.payloadDigest && page?.status === 200 && page.html && page.csp
    return { status: ok ? "passed" : "failed", info: parsed, page }
  } finally { rmSync(scratch, { recursive: true, force: true, maxRetries: 3 }) }
}

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [mode, ...rest] = process.argv.slice(2)
  const { values } = parseArgs({ args: rest, options: { out: { type: "string" }, dir: { type: "string" }, targets: { type: "string" }, downloads: { type: "string" }, desktop: { type: "string" }, smoke: { type: "boolean" }, ref: { type: "string" } }, strict: true })
  let r
  if (mode === "assemble" && values.out) {
    const downloads = path.resolve(values.downloads ?? process.env.AGENV_NODE_DOWNLOADS ?? path.join(os.tmpdir(), "agenv-node-dist"))
    await rerunUnderPinned(import.meta.url, downloads)
    const desktopDir = values.desktop ?? process.env.AGENV_DESKTOP_DIR
    r = await assemble({ out: path.resolve(values.out), targets: (values.targets ?? "win-x64,linux-x64,darwin-arm64").split(","), downloads, ref: values.ref ?? "HEAD", desktop: desktopDir ? path.resolve(desktopDir) : null })
    process.exitCode = r.status === "assembled" ? 0 : 1
  } else if (mode === "verify" && values.dir) {
    const v = verifyCandidate(path.resolve(values.dir))
    r = { status: v.problems.length ? "failed" : "verified", problems: v.problems }
    if (!v.problems.length && values.smoke) r.smoke = await smoke(path.resolve(values.dir))
    process.exitCode = v.problems.length || (r.smoke && r.smoke.status !== "passed") ? 1 : 0
  } else { process.stderr.write("usage: release-candidate.mjs assemble --out <dir> | verify --dir <dir> [--smoke]\n"); process.exit(2) }
  process.stdout.write(JSON.stringify(r, null, 2) + "\n")
}
