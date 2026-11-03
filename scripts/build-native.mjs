#!/usr/bin/env node
// Builds a checkout-free agenv binary (task 17): a Node single executable application whose
// virtual file system carries the package payload (the tracked files packaging/allowlist.json
// names plus the production node_modules) and packaging/native-main.mjs as its ES module main.
// The runtime is pinned in packaging/sea.json; the blob is made by that exact release, so the
// build runs --build-sea under the pinned host binary and injects into the pinned target binary,
// both checked against the sha256 nodejs.org publishes. A target this host cannot finish prints
// status "blocked" with its reason and never a binary claimed to work.
//   node scripts/build-native.mjs --out <dir> [--target win-x64|linux-x64|darwin-arm64] [--downloads <dir>]
// Prints one JSON result; exits 0 built, 1 blocked, 2 usage error.
import { execFileSync, spawnSync } from "node:child_process"
import { createHash } from "node:crypto"
import { chmodSync, createWriteStream, existsSync, mkdirSync, readFileSync, readdirSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs"
import os from "node:os"
import path from "node:path"
import { pipeline } from "node:stream/promises"
import { fileURLToPath } from "node:url"
import { parseArgs } from "node:util"
import { matchesAllowlist } from "./package-check.mjs"

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..")
const sha256 = (bytes) => createHash("sha256").update(bytes).digest("hex")
// Which interpreter a shipped script needs on the machine; the binary itself needs no Node.
const INTERPRETERS = { ".ps1": "pwsh", ".sh": "sh", ".command": "sh" }
// Windows ships bsdtar in System32; a GNU tar earlier on PATH (Git for Windows) reads C: as a remote host.
const TAR = process.platform === "win32" ? path.join(process.env.SystemRoot ?? "C:\\Windows", "System32", "tar.exe") : "tar"

export function hostTarget(platform = process.platform, arch = process.arch) {
  return { "win32-x64": "win-x64", "linux-x64": "linux-x64", "darwin-arm64": "darwin-arm64" }[platform + "-" + arch] ?? null
}

function walk(dir, rel, out) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const abs = path.join(dir, entry.name)
    const r = rel + "/" + entry.name
    if (entry.isDirectory()) walk(abs, r, out)
    else if (entry.isFile()) out.push(r)
  }
  return out
}

// The payload: what npm would publish from one commit (HEAD unless named), read from git so edits
// other writers hold in the working tree never ship, plus the production dependencies.
export function payloadFiles(root = ROOT, ref = "HEAD") {
  const include = JSON.parse(execFileSync("git", ["-C", root, "show", ref + ":packaging/allowlist.json"]).toString()).include
  const tree = execFileSync("git", ["-C", root, "-c", "core.quotepath=false", "ls-tree", "-r", "-z", ref], { maxBuffer: 1 << 28 }).toString().split("\0").filter(Boolean)
  const modes = {}
  for (const line of tree) { const [meta, file] = line.split("\t"); modes[file] = meta.split(" ")[0] }
  const tracked = Object.keys(modes).filter((f) => modes[f] !== "120000" && (f === "package.json" || matchesAllowlist(f, include)))
  const files = [...tracked]
  const lock = JSON.parse(readFileSync(path.join(root, "package-lock.json"), "utf8"))
  const missing = []
  for (const [key, meta] of Object.entries(lock.packages ?? {})) {
    if (!key || meta.dev || meta.optional) continue
    const dir = path.join(root, key)
    if (!existsSync(dir)) { missing.push(key); continue }
    files.push(...walk(dir, key, []))
  }
  return { files: [...new Set(files)].sort(), tracked, modes, missing }
}

export function describePayload(sourceOf, files, modes = {}) {
  const entries = {}
  const prerequisites = new Set()
  for (const rel of files) {
    const abs = sourceOf(rel)
    const mode = modes[rel] ?? (process.platform !== "win32" && (statSync(abs).mode & 0o111) ? "100755" : "100644")
    entries[rel] = { sha256: sha256(readFileSync(abs)), mode }
    const interpreter = INTERPRETERS[path.extname(rel)]
    if (interpreter && !rel.startsWith("node_modules/")) prerequisites.add(interpreter)
  }
  const payloadDigest = sha256(Object.entries(entries).map(([rel, e]) => rel + "\0" + e.sha256 + "\0" + e.mode).join("\n"))
  return { files: entries, payloadDigest, prerequisites: [...prerequisites].sort() }
}

async function fetchVerified(url, file, expected) {
  if (existsSync(file) && sha256(readFileSync(file)) === expected) return { file, downloaded: false }
  mkdirSync(path.dirname(file), { recursive: true })
  const res = await fetch(url)
  if (!res.ok) throw new Error("download " + url + " answered " + res.status)
  const part = file + ".part"
  await pipeline(res.body, createWriteStream(part))
  const actual = sha256(readFileSync(part))
  if (actual !== expected) { rmSync(part, { force: true }); throw new Error("sha256 of " + url + " is " + actual + ", SHASUMS256.txt says " + expected) }
  rmSync(file, { force: true })
  writeFileSync(file, readFileSync(part)); rmSync(part, { force: true })
  return { file, downloaded: true }
}

// The one node binary out of a release archive, through the platform's own tar (bsdtar on
// Windows and macOS reads zip too) or unzip.
export function extractMember(archive, member, dir) {
  const dest = path.join(dir, member)
  if (existsSync(dest)) return dest
  mkdirSync(dir, { recursive: true })
  const zip = archive.endsWith(".zip")
  const r = zip && process.platform === "linux"
    ? spawnSync("unzip", ["-o", "-q", archive, member, "-d", dir], { stdio: "pipe" })
    : spawnSync(TAR, ["-xf", archive, "-C", dir, member], { stdio: "pipe" })
  if (r.error || r.status !== 0 || !existsSync(dest)) throw new Error("could not extract " + member + " from " + path.basename(archive) + ": " + (r.error?.message ?? String(r.stderr).trim()))
  return dest
}

// --build-sea and the zip writer belong to the pinned release, so a script started by any other
// Node re-runs itself under it with the same arguments and exits with its status.
export async function rerunUnderPinned(scriptUrl, downloads) {
  const sea = JSON.parse(readFileSync(path.join(ROOT, "packaging/sea.json"), "utf8"))
  const host = hostTarget()
  if (!host || process.version === "v" + sea.runtime) return
  const pinned = await runtimeBinary(sea, host, downloads)
  const child = spawnSync(pinned, ["--disable-warning=ExperimentalWarning", fileURLToPath(scriptUrl), ...process.argv.slice(2)], { stdio: "inherit" })
  process.exit(child.status ?? 1)
}

async function runtimeBinary(sea, target, downloads) {
  const t = sea.targets[target]
  const archive = path.join(downloads, t.archive)
  await fetchVerified(sea.distBase + t.archive, archive, t.sha256)
  return extractMember(archive, t.member, path.join(downloads, "extracted"))
}

export async function build({ out, target, downloads, root = ROOT, ref = "HEAD" }) {
  const sea = JSON.parse(readFileSync(path.join(root, "packaging/sea.json"), "utf8"))
  const host = hostTarget()
  const result = { target, runtime: sea.runtime, host: process.platform + "-" + process.arch, status: "blocked" }
  if (!sea.targets[target]) return { ...result, reason: "no pinned runtime for target " + target }
  if (!host) return { ...result, reason: "no pinned runtime runs on this host (" + result.host + ")" }
  const { files, tracked, modes, missing } = payloadFiles(root, ref)
  if (missing.length) return { ...result, reason: "production dependencies are not installed (run npm ci): " + missing.join(", ") }
  const commit = execFileSync("git", ["-C", root, "rev-parse", "--verify", ref + "^{commit}"]).toString().trim()
  const work = path.join(out, "work-" + target)
  rmSync(work, { recursive: true, force: true })
  const stage = path.join(work, "commit")
  mkdirSync(stage, { recursive: true })
  const tar = path.join(work, "commit.tar")
  execFileSync("git", ["-C", root, "archive", "--format=tar", "-o", tar, commit, "--", "packaging/native-main.mjs", ...tracked], { maxBuffer: 1 << 28 })
  execFileSync(TAR, ["-xf", tar, "-C", stage])
  const trackedSet = new Set(tracked)
  const sourceOf = (rel) => path.join(trackedSet.has(rel) ? stage : root, rel)
  const described = describePayload(sourceOf, files, modes)
  const payload = { target, runtime: sea.runtime, commit, ...described }

  const payloadJson = path.join(work, "payload.json")
  writeFileSync(payloadJson, JSON.stringify(payload) + "\n")
  const archive = path.join(work, "payload.zip")
  const { zipFiles } = await import("node:zlib")
  await pipeline(zipFiles([[payloadJson, "payload.json"], ...files.map((rel) => [sourceOf(rel), "app/" + rel])]), createWriteStream(archive))

  const hostNode = await runtimeBinary(sea, host, downloads)
  const targetNode = target === host ? hostNode : await runtimeBinary(sea, target, downloads)
  const output = path.join(out, target, sea.targets[target].output)
  mkdirSync(path.dirname(output), { recursive: true })
  rmSync(output, { force: true })
  const config = path.join(work, "sea-config.json")
  // A relative main: the blob keeps the path as written, and a Windows path breaks a Linux binary.
  writeFileSync(path.join(work, "native-main.mjs"), readFileSync(path.join(stage, "packaging/native-main.mjs")))
  writeFileSync(config, JSON.stringify({ main: "native-main.mjs", mainFormat: "module", executable: targetNode, output, disableExperimentalSEAWarning: true, useSnapshot: false, useCodeCache: false, useVfs: true, vfsArchive: archive, execArgvExtension: "none" }, null, 2))
  const made = spawnSync(hostNode, ["--build-sea", config], { cwd: work, stdio: "pipe", timeout: 240_000 })
  const log = (String(made.stdout) + String(made.stderr)).trim().slice(-2000)
  if (made.error || made.status !== 0 || !existsSync(output)) return { ...result, reason: "--build-sea failed: " + (made.error?.message ?? "exit " + made.status), log }
  if (process.platform !== "win32") chmodSync(output, 0o755)
  const notes = []
  if (target.startsWith("darwin")) {
    const signed = process.platform === "darwin" ? spawnSync("codesign", ["--sign", "-", "--force", output], { stdio: "pipe" }) : null
    if (!signed || signed.status !== 0) return { ...result, status: "blocked", reason: "the macOS binary needs an ad-hoc signature, which only codesign on macOS makes", output, log }
    notes.push("ad-hoc signed; no clean macOS guest exists, so it stays unverified")
  }
  const bytes = readFileSync(output)
  return { ...result, status: "built", output, bytes: bytes.length, sha256: sha256(bytes), payloadDigest: payload.payloadDigest, files: files.length, prerequisites: payload.prerequisites, osPrerequisites: sea.targets[target].osPrerequisites ?? [], commit, notes }
}

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  let values
  try { ({ values } = parseArgs({ options: { out: { type: "string" }, target: { type: "string" }, downloads: { type: "string" } }, strict: true })) }
  catch (e) { process.stderr.write(e.message + "\n"); process.exit(2) }
  if (!values.out) { process.stderr.write("--out <dir> is required\n"); process.exit(2) }
  const target = values.target ?? hostTarget()
  const downloads = path.resolve(values.downloads ?? process.env.AGENV_NODE_DOWNLOADS ?? path.join(os.tmpdir(), "agenv-node-dist"))
  let r
  try {
    await rerunUnderPinned(import.meta.url, downloads)
    r = await build({ out: path.resolve(values.out), target, downloads })
  } catch (e) { r = { target, status: "blocked", reason: e.message } }
  process.stdout.write(JSON.stringify(r, null, 2) + "\n")
  process.exitCode = r.status === "built" ? 0 : 1
}
