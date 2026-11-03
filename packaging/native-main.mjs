// The entry of a native agenv binary (task 17). The binary carries the package payload as a
// read-only virtual file system (Node SEA "useVfs"). Scripts the CLI hands to pwsh or a shell must
// be real files, so the payload is copied once into a directory named for its digest, every file
// is checked against the sha256 recorded at build on every launch, and the CLI runs from there.
// A copy that no longer matches is refused, since the CLI would otherwise run a changed script.
import { createHash } from "node:crypto"
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs"
import os from "node:os"
import path from "node:path"
import { pathToFileURL } from "node:url"

const FAILURE = 5 // src/schema.mjs EXIT.failure
const mount = import.meta.dirname
const payload = JSON.parse(readFileSync(path.join(mount, "payload.json"), "utf8"))
const sha256 = (bytes) => createHash("sha256").update(bytes).digest("hex")

function cacheRoot(env) {
  if (env.AGENV_NATIVE_CACHE) return path.resolve(env.AGENV_NATIVE_CACHE)
  if (process.platform === "win32") return path.join(env.LOCALAPPDATA || path.join(os.homedir(), "AppData", "Local"), "agenv", "native")
  if (process.platform === "darwin") return path.join(os.homedir(), "Library", "Caches", "agenv", "native")
  return path.join(env.XDG_CACHE_HOME || path.join(os.homedir(), ".cache"), "agenv", "native")
}

function mismatches(dir) {
  const bad = []
  for (const [rel, { sha256: expected }] of Object.entries(payload.files)) {
    let actual = null
    try { actual = sha256(readFileSync(path.join(dir, rel))) } catch {}
    if (actual !== expected) bad.push({ file: rel, expected, actual })
  }
  return bad
}

// Written beside the target and moved over it only once every digest matches.
function extract(dir) {
  const staging = dir + ".partial-" + process.pid
  rmSync(staging, { recursive: true, force: true })
  for (const [rel, { mode }] of Object.entries(payload.files)) {
    const file = path.join(staging, rel)
    mkdirSync(path.dirname(file), { recursive: true })
    writeFileSync(file, readFileSync(path.join(mount, "app", rel)))
    if (mode === "100755" && process.platform !== "win32") chmodSync(file, 0o755)
  }
  const bad = mismatches(staging)
  if (bad.length) { rmSync(staging, { recursive: true, force: true }); return { bad, source: "embedded payload" } }
  try { renameSync(staging, dir) } catch (e) {
    rmSync(staging, { recursive: true, force: true })
    if (!existsSync(dir)) throw e
  }
  return { bad: [], extracted: true }
}

function refuse(dir, { bad, source }) {
  const first = bad[0]
  process.stderr.write("agenv: the " + (source ?? "installed copy at " + dir) + " does not match this binary: " + first.file + " (expected sha256 " + first.expected + ", found " + (first.actual ?? "no file") + ")" + (bad.length > 1 ? " and " + (bad.length - 1) + " more" : "") + ".\n" + (source ? "" : "Delete " + dir + " and run agenv again to restore it from the binary.\n"))
  process.exitCode = FAILURE
}

const dir = path.join(cacheRoot(process.env), payload.payloadDigest.slice(0, 16))
let state = existsSync(dir) ? { bad: mismatches(dir), extracted: false } : extract(dir)
if (state.bad.length) refuse(dir, state)
else if (process.argv[2] === "--native-info") {
  const { isSea } = await import("node:sea")
  process.stdout.write(JSON.stringify({ runtime: process.version, platform: process.platform, arch: process.arch, sea: isSea(), target: payload.target, commit: payload.commit, payloadDigest: payload.payloadDigest, files: Object.keys(payload.files).length, applicationRoot: dir, extracted: state.extracted, verified: true }, null, 2) + "\n")
} else {
  // bin/agenv.mjs runs itself when argv[1] names it, so the CLI keeps one entry for both deliveries.
  process.argv[1] = path.join(dir, "bin", "agenv.mjs")
  await import(pathToFileURL(process.argv[1]).href)
}
