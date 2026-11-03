// A detection probe that could not answer (a failed or timed-out OS query, a settings file that
// exists but cannot be read) must surface as a detection failure with its cause, never as "not
// installed" or "no settings", since load would then plan an install over a working copy and
// follow would skip the local-edit check (F2 pre-pass, demock and remove-ai-slops reads).
import assert from "node:assert/strict"
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import os from "node:os"
import path from "node:path"
import { test } from "node:test"

const scratch = (t, name) => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "agenv-probe-" + name + "-"))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}

// A SystemRoot whose powershell.exe is a copy of node, which rejects -NoProfile and exits 9: an
// OS query that ran and failed.
function brokenSystemRoot(t) {
  const root = scratch(t, "sysroot")
  const dir = path.join(root, "System32", "WindowsPowerShell", "v1.0")
  mkdirSync(dir, { recursive: true })
  copyFileSync(process.execPath, path.join(dir, "powershell.exe"))
  return root
}

test("windows-terminal: a failed Get-AppxPackage is a detection failure, not an absent app", async (t) => {
  const { detect } = await import("../../adapters/windows-terminal/adapter.mjs")
  const home = scratch(t, "home")
  const ctx = { platform: "win32", home, env: { SystemRoot: brokenSystemRoot(t), LOCALAPPDATA: path.join(home, "AppData", "Local") } }
  await assert.rejects(detect(ctx), { code: "probe-failed" })
})

test("agent-desktop: a failed Get-AppxPackage is a detection failure, not an absent app", async (t) => {
  const { detectApp } = await import("../../adapters/agent-desktop/adapter.mjs")
  const home = scratch(t, "home")
  await assert.rejects(detectApp("claude-desktop", { platform: "win32", home, env: { SystemRoot: brokenSystemRoot(t) } }), { code: "probe-failed" })
})

// Where the OS's own probe binary is missing (a Windows platform simulated on Linux, a stripped
// image), no MSIX package or WSL can be present, so the tool reads as absent.
test("windows probes: a missing powershell.exe or wsl.exe reads as absent", async (t) => {
  const home = scratch(t, "home")
  const ctx = { platform: "win32", home, env: { SystemRoot: scratch(t, "empty-sysroot"), LOCALAPPDATA: path.join(home, "AppData", "Local"), PATH: scratch(t, "empty-path") } }
  const wt = await import("../../adapters/windows-terminal/adapter.mjs")
  assert.equal((await wt.detect(ctx)).installed, false)
  const desk = await import("../../adapters/agent-desktop/adapter.mjs")
  assert.equal((await desk.detectApp("chatgpt-desktop", ctx)).installed, false)
  const wsl = await import("../../adapters/wsl/adapter.mjs")
  assert.equal((await wsl.detect(ctx)).installed, false)
})

// On a Linux runner simulating win32 the probe's Windows path is not even absolute, so starting it
// throws before anything runs; a relative SystemRoot reproduces that throw on any host.
test("windows probes: a probe path that is not a file here reads as absent, never as a throw", async (t) => {
  const home = scratch(t, "home")
  const ctx = { platform: "win32", home, env: { SystemRoot: "no-such-root", LOCALAPPDATA: path.join(home, "AppData", "Local"), PATH: scratch(t, "empty-path") } }
  for (const [file, call] of [["windows-terminal", (m) => m.detect(ctx)], ["agent-desktop", (m) => m.detectApp("claude-desktop", ctx)], ["wsl", (m) => m.detect(ctx)]]) {
    const m = await import("../../adapters/" + file + "/adapter.mjs")
    assert.equal((await call(m)).installed, false, file)
  }
})

test("wsl: a timed-out wsl --version is a detection failure, while the inbox usage error still reads as absent", async (t) => {
  const { detect } = await import("../../adapters/wsl/adapter.mjs")
  const home = scratch(t, "home")
  const ctx = (r) => ({ platform: "win32", home, env: {}, wslVersion: async () => r })
  await assert.rejects(detect(ctx({ exit: null, timedOut: true, error: "timeout", stdout: { text: "" } })), { code: "probe-failed" })
  assert.equal((await detect(ctx({ exit: 1, timedOut: false, error: null, stdout: { text: "Usage: wsl.exe [Argument]" } }))).installed, false)
})

test("lazycodex and opencodex: an unreadable config.toml is an error, not an absent one", async (t) => {
  const home = scratch(t, "home")
  mkdirSync(path.join(home, ".codex", "config.toml"), { recursive: true })
  const ctx = { platform: process.platform, home, env: { CODEX_HOME: path.join(home, ".codex"), CODEX_LOCAL_BIN_DIR: path.join(home, "bin") } }
  const lazy = await import("../../adapters/lazycodex/adapter.mjs")
  await assert.rejects(lazy.adapters[0].detect(ctx), { code: "EISDIR" })
  const ocx = await import("../../adapters/opencodex/adapter.mjs")
  assert.throws(() => ocx.readCodexRoute(ctx), { code: "EISDIR" })
})

test("cli-proxy-api: an unreadable current pointer or versions folder is an error, while a missing one is absent", async (t) => {
  const A = await import("../../adapters/cli-proxy-api/adapter.mjs")
  const root = scratch(t, "root")
  const ctx = { platform: process.platform, home: root, installRoot: root, env: {} }
  assert.equal(A.readPointer(ctx), null)
  assert.deepEqual(A.ownedVersions(ctx), [])
  mkdirSync(A.layoutFor(ctx).pointer, { recursive: true })
  assert.throws(() => A.readPointer(ctx), { code: "EISDIR" })
  // versions/ is the pointer's folder, so the file-in-its-place plant gets its own root.
  const other = scratch(t, "root2")
  const c2 = { ...ctx, home: other, installRoot: other }
  writeFileSync(A.layoutFor(c2).versionsDir, "")
  assert.throws(() => A.ownedVersions(c2), { code: "ENOTDIR" })
})

test("cursor desktop: an unreadable package.json leaves the version unknown and says so", async (t) => {
  const { detectDesktop } = await import("../../adapters/cursor/adapter.mjs")
  const home = scratch(t, "home")
  const dir = path.join(home, "AppData", "Local", "Programs", "cursor")
  mkdirSync(path.join(dir, "resources", "app", "package.json"), { recursive: true })
  writeFileSync(path.join(dir, "Cursor.exe"), "")
  const d = await detectDesktop({ platform: "win32", home, env: { LOCALAPPDATA: path.join(home, "AppData", "Local"), ProgramFiles: path.join(home, "pf") } })
  assert.equal(d.installed, true)
  assert.equal(d.route.version, null)
  assert.ok(d.ambiguities.some((a) => a.kind === "unreadable-version"), JSON.stringify(d.ambiguities))
})
