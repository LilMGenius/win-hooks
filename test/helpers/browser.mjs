// A real browser for UI cases: headless Chrome or Edge driven over the DevTools protocol, in its
// own throwaway profile, ended (with its whole process tree) when the case ends.
import { spawn, spawnSync } from "node:child_process"
import { existsSync, readFileSync, writeFileSync } from "node:fs"
import path from "node:path"

function candidates(env = process.env) {
  if (env.AGENV_BROWSER) return [env.AGENV_BROWSER]
  if (process.platform === "win32") {
    const roots = [env.PROGRAMFILES, env["PROGRAMFILES(X86)"], env.LOCALAPPDATA].filter(Boolean)
    return roots.flatMap((r) => [path.join(r, "Google", "Chrome", "Application", "chrome.exe"), path.join(r, "Microsoft", "Edge", "Application", "msedge.exe")])
  }
  if (process.platform === "darwin") return ["/Applications/Google Chrome.app/Contents/MacOS/Google Chrome", "/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge", "/Applications/Chromium.app/Contents/MacOS/Chromium"]
  return (env.PATH ?? "").split(":").flatMap((d) => ["google-chrome", "google-chrome-stable", "chromium", "chromium-browser", "microsoft-edge"].map((n) => path.join(d, n)))
}

export const findBrowser = () => candidates().find((f) => existsSync(f)) ?? null

class Cdp {
  constructor(ws) {
    this.ws = ws
    this.id = 0
    this.pending = new Map()
    this.listeners = []
    ws.addEventListener("message", (m) => {
      const msg = JSON.parse(m.data)
      if (msg.id && this.pending.has(msg.id)) {
        const { resolve, reject } = this.pending.get(msg.id)
        this.pending.delete(msg.id)
        if (msg.error) reject(new Error(msg.error.message)); else resolve(msg.result)
      } else if (msg.method) for (const l of this.listeners) l(msg)
    })
  }
  send(method, params = {}) {
    const id = ++this.id
    return new Promise((resolve, reject) => { this.pending.set(id, { resolve, reject }); this.ws.send(JSON.stringify({ id, method, params })) })
  }
  on(fn) { this.listeners.push(fn) }
}

export async function launchBrowser(ctx, exe) {
  const dir = ctx.tmp("browser")
  const args = ["--headless=new", "--disable-gpu", "--no-first-run", "--no-default-browser-check", "--disable-extensions", "--disable-background-networking", "--disable-sync", "--disable-component-update", "--password-store=basic", "--use-mock-keychain", "--remote-debugging-port=0", "--user-data-dir=" + dir, "about:blank"]
  // GitHub's Ubuntu runners forbid the unprivileged namespaces Chrome's sandbox needs.
  if (process.platform === "linux" && process.env.CI) args.unshift("--no-sandbox")
  const child = spawn(exe, args, { stdio: ["ignore", "ignore", "pipe"], windowsHide: true })
  let stderr = ""
  child.stderr.on("data", (b) => { stderr = (stderr + b).slice(-4000) })
  const startedAt = new Date().toISOString()
  const portFile = path.join(dir, "DevToolsActivePort")
  const deadline = Date.now() + 60_000
  // Chrome writes the file while the read may already run (EBUSY on Windows), so read until it parses.
  const readPort = () => { try { const n = Number(readFileSync(portFile, "utf8").split("\n")[0]); return n > 0 ? n : null } catch { return null } }
  let port = null
  while (!(port = readPort()) && Date.now() < deadline && child.exitCode === null) await new Promise((r) => setTimeout(r, 100))
  const end = () => {
    if (child.exitCode === null) {
      if (process.platform === "win32") spawnSync(path.join(process.env.SystemRoot ?? "C:\\Windows", "System32", "taskkill.exe"), ["/PID", String(child.pid), "/T", "/F"], { stdio: "ignore", windowsHide: true })
      else child.kill("SIGKILL")
    }
    child.stderr.destroy()
    child.unref()
  }
  if (!port) { const exit = child.exitCode; end(); throw new Error("the browser did not open its DevTools port within 60 s (exit " + exit + "): " + stderr.trim().split("\n").slice(-5).join(" | ")) }
  let ws
  try {
    const list = await (await fetch("http://127.0.0.1:" + port + "/json/list")).json()
    const page = list.find((t) => t.type === "page")
    ws = new WebSocket(page.webSocketDebuggerUrl)
    await new Promise((resolve, reject) => { ws.addEventListener("open", resolve, { once: true }); ws.addEventListener("error", () => reject(new Error("DevTools socket failed")), { once: true }) })
  } catch (e) { end(); throw e }
  const cdp = new Cdp(ws)
  const events = []
  cdp.on((m) => { if (m.method === "Runtime.exceptionThrown" || m.method === "Log.entryAdded" || (m.method === "Runtime.consoleAPICalled" && m.params.type === "error")) events.push(m) })
  await cdp.send("Page.enable")
  await cdp.send("Runtime.enable")
  await cdp.send("Log.enable")
  const version = await cdp.send("Browser.getVersion")

  const evaluate = async (expression) => {
    const r = await cdp.send("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true })
    if (r.exceptionDetails) throw new Error("page script failed: " + (r.exceptionDetails.exception?.description ?? r.exceptionDetails.text))
    return r.result.value
  }
  return {
    exe,
    product: version.product,
    startedAt,
    events,
    evaluate,
    async goto(url) {
      const loaded = new Promise((resolve) => cdp.on((m) => { if (m.method === "Page.loadEventFired") resolve() }))
      await cdp.send("Page.navigate", { url })
      let timer
      await Promise.race([loaded, new Promise((r) => { timer = setTimeout(r, 15_000) })])
      clearTimeout(timer)
    },
    async waitFor(expression, timeoutMs = 20_000) {
      const deadline = Date.now() + timeoutMs
      while (Date.now() < deadline) {
        const v = await evaluate(expression).catch(() => null)
        if (v) return v
        await new Promise((r) => setTimeout(r, 100))
      }
      return null
    },
    async key(key, code = key) {
      for (const type of ["keyDown", "keyUp"]) await cdp.send("Input.dispatchKeyEvent", { type, key, code, windowsVirtualKeyCode: { Tab: 9, Enter: 13, Escape: 27 }[key] ?? 0 })
    },
    async colorScheme(value) {
      await cdp.send("Emulation.setEmulatedMedia", { features: [{ name: "prefers-color-scheme", value }] })
    },
    async viewport(width, height) {
      await cdp.send("Emulation.setDeviceMetricsOverride", { width, height, deviceScaleFactor: 1, mobile: width <= 480 })
    },
    // A JPEG of the whole page, scaled so its long side stays at or under 1600 pixels.
    async capture(file) {
      const { width, height } = await evaluate("({ width: document.documentElement.clientWidth, height: Math.max(document.documentElement.scrollHeight, innerHeight) })")
      const scale = Math.min(1, 1600 / Math.max(width, height))
      const shot = await cdp.send("Page.captureScreenshot", { format: "jpeg", quality: 82, captureBeyondViewport: true, clip: { x: 0, y: 0, width, height, scale } })
      const bytes = Buffer.from(shot.data, "base64")
      writeFileSync(file, bytes)
      return { file, width: Math.round(width * scale), height: Math.round(height * scale), bytes: bytes.length }
    },
    close() { try { ws.close() } catch {} end() },
  }
}
