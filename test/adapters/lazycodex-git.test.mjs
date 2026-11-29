// Codex clones the LazyCodex marketplace with git, so a clean machine needs git before LazyCodex,
// and a git installed earlier in the same load is on the PATH a fresh launch reads but not on this
// process's. Measured on clean-windows-guest (task-45 live load): "install lazycodex 5.1.59" failed with
// "The system cannot find the file specified. (os error 2)", which codex prints for "failed to run
// git clone ... program not found".
import assert from "node:assert/strict"
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import os from "node:os"
import path from "node:path"
import { test } from "node:test"
import { pathToFileURL } from "node:url"

test("lazycodex install requires git and starts codex with git's folder on PATH", async (t) => {
  const L = await import("../../src/lifecycle.mjs")
  const { adapters } = await import("../../adapters/lazycodex/adapter.mjs")
  const a = adapters[0]
  const dir = mkdtempSync(path.join(os.tmpdir(), "agenv-lazy-git-"))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const win = process.platform === "win32"
  // codex is a copy of node whose preload records the PATH it was started with, then exits.
  const codexDir = path.join(dir, "codex-bin")
  const gitDir = path.join(dir, "git-bin")
  mkdirSync(codexDir); mkdirSync(gitDir)
  copyFileSync(process.execPath, path.join(codexDir, win ? "codex.exe" : "codex"))
  writeFileSync(path.join(gitDir, win ? "git.exe" : "git"), "")
  const record = path.join(dir, "path.txt")
  const preload = path.join(dir, "record.mjs")
  writeFileSync(preload, "import fs from 'node:fs'; const k = Object.keys(process.env).find((x) => x.toUpperCase() === 'PATH'); fs.appendFileSync(" + JSON.stringify(record) + ", process.env[k] + '\\n'); process.exit(0)\n")
  const home = path.join(dir, "home")
  mkdirSync(home)
  // No folder that may hold a real git (Ubuntu's /usr/bin does): the copied node needs no PATH, and
  // a git found there would rightly leave codex's PATH as it is.
  const system = win ? [process.env.SystemRoot + "\\System32"] : []
  const env = { CODEX_HOME: path.join(home, ".codex"), CODEX_LOCAL_BIN_DIR: path.join(home, "bin"), SystemRoot: process.env.SystemRoot, PATHEXT: process.env.PATHEXT, NODE_OPTIONS: "--import=" + pathToFileURL(preload).href, PATH: [codexDir, ...system].join(path.delimiter) }
  // git is found only where a fresh launch looks, as after a winget install earlier in the load.
  const ctx = { platform: process.platform, home, env, freshWhich: async (c) => (c === "git" ? path.join(gitDir, win ? "git.exe" : "git") : null) }
  const pf = await L.preflight(a, "install", ctx, { version: "5.1.59" }, { installed: false })
  assert.ok(pf.requires.includes("git"), "install requires " + JSON.stringify(pf.requires))
  await L.applyOperation(a, "install", ctx, { version: "5.1.59" })
  const paths = readFileSync(record, "utf8").trim().split("\n")
  assert.ok(paths.length >= 2, "codex ran " + paths.length + " time(s)")
  for (const p of paths) assert.ok(p.split(path.delimiter).includes(gitDir), "codex started without git's folder: " + p)
})
