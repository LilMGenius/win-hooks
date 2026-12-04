// Windows PowerShell keeps its module analysis cache under the local application data folder. When
// Windows reports no such folder (the USERPROFILE a test or a probe's scratch home names has no
// AppData\Local), PowerShell writes Microsoft\Windows\PowerShell\ModuleAnalysisCache relative to its
// working folder, which left that folder in the product root after verify runs started from it.
// The stand-in powershell.exe asks .NET for the folder the same way and writes that same cache file
// when the answer is empty, so each probe here must leave the folder it is called from untouched.
// The cache is a file, as a real run leaves it: the probes' shared working folder under the temp
// directory already held one on a machine where Windows PowerShell had run there, and a stand-in that
// made a folder of that name stopped with an IOException (exit 0xE0434352) before any check ran.
import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs"
import os from "node:os"
import path from "node:path"
import { test } from "node:test"
import { probe, run } from "../../src/runtime.mjs"

const win = process.platform === "win32"
const skip = !win && "Windows PowerShell probes run only on Windows"

// A console program built once by Windows PowerShell's own compiler (Add-Type -OutputType ConsoleApplication).
function standInSystemRoot(t) {
  const root = mkdtempSync(path.join(os.tmpdir(), "agenv-ps-standin-"))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const dir = path.join(root, "System32", "WindowsPowerShell", "v1.0")
  mkdirSync(dir, { recursive: true })
  const src = path.join(root, "standin.cs")
  writeFileSync(src, [
    "using System; using System.IO;",
    "public static class P { public static int Main(string[] a) {",
    "  if (Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData) == \"\") {",
    "    string dir = Path.Combine(\"Microsoft\", \"Windows\", \"PowerShell\");",
    "    Directory.CreateDirectory(dir);",
    "    string cache = Path.Combine(dir, \"ModuleAnalysisCache\");",
    "    if (!Directory.Exists(cache)) File.WriteAllText(cache, \"\"); }",
    "  return 0; } }",
  ].join("\n"))
  const ps = path.join(process.env.SystemRoot, "System32", "WindowsPowerShell", "v1.0", "powershell.exe")
  const build = "Add-Type -TypeDefinition ([IO.File]::ReadAllText('" + src + "')) -OutputAssembly '" + path.join(dir, "powershell.exe") + "' -OutputType ConsoleApplication"
  const r = spawnSync(ps, ["-NoProfile", "-NonInteractive", "-Command", build], { encoding: "utf8", windowsHide: true, timeout: 120_000 })
  assert.equal(r.status, 0, "could not build the stand-in: " + r.stderr)
  return root
}

async function leftInCaller(t, call) {
  const caller = mkdtempSync(path.join(os.tmpdir(), "agenv-pscwd-"))
  t.after(() => rmSync(caller, { recursive: true, force: true }))
  const home = path.join(caller, "home")
  mkdirSync(home)
  const prev = process.cwd()
  process.chdir(caller)
  try { await call(home) } finally { process.chdir(prev) }
  return readdirSync(caller).filter((n) => n !== "home")
}

const adapterProbes = [
  ["windows-terminal detect", async (ctx) => (await import("../../adapters/windows-terminal/adapter.mjs")).detect(ctx)],
  ["agent-desktop detect", async (ctx) => (await import("../../adapters/agent-desktop/adapter.mjs")).detectApp("claude-desktop", ctx)],
]

test("adapter PowerShell probes write nothing into the folder they are called from", { skip }, async (t) => {
  const standIn = standInSystemRoot(t)
  for (const systemRoot of [standIn, process.env.SystemRoot]) {
    for (const [name, call] of adapterProbes) {
      const left = await leftInCaller(t, (home) => call({ platform: "win32", home, env: { PATH: home, SystemRoot: systemRoot, USERPROFILE: home } }))
      assert.deepEqual(left, [], name + " with " + (systemRoot === standIn ? "the stand-in" : "Windows PowerShell") + " wrote into the caller's folder")
    }
  }
})

test("a probe's scratch home gives PowerShell a local application data folder, so nothing lands in the caller's folder", { skip }, async (t) => {
  const exe = path.join(standInSystemRoot(t), "System32", "WindowsPowerShell", "v1.0", "powershell.exe")
  const left = await leftInCaller(t, () => probe(process.env, async (env) => {
    const r = await run({ executable: exe, args: [], env, timeoutMs: 60_000 })
    assert.equal(r.exit, 0, r.stderr.text)
  }))
  assert.deepEqual(left, [])
})
