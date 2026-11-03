// agenv ui: open the local window over this machine's engine. It serves the built page from the
// package on 127.0.0.1, opens it in the default browser with the launch secret in the URL fragment
// and stops on Ctrl+C. --no-open prints that URL instead, for a browser the user picks.
import { spawn } from "node:child_process"
import { existsSync } from "node:fs"
import path from "node:path"
import { EXIT } from "../schema.mjs"
import { APPLICATION_ROOT } from "../commands/context.mjs"
import { createEngine } from "./engine.mjs"
import { startUiServer } from "./server.mjs"

export const DIST = path.join(APPLICATION_ROOT, "ui", "dist")

// The OS's own URL handler; rundll32 keeps the fragment, which start and explorer can drop.
function opener(platform, url, env) {
  if (platform === "win32") return [path.join(env.SystemRoot ?? "C:\\Windows", "System32", "rundll32.exe"), ["url.dll,FileProtocolHandler", url]]
  if (platform === "darwin") return ["/usr/bin/open", [url]]
  return ["xdg-open", [url]]
}

function openBrowser(platform, url, env) {
  const [exe, args] = opener(platform, url, env)
  return new Promise((resolve) => {
    const child = spawn(exe, args, { detached: true, stdio: "ignore", windowsHide: true })
    child.once("error", (e) => resolve(e.message))
    child.once("spawn", () => { child.unref(); resolve(null) })
  })
}

export async function ui(values, m, { out = process.stdout, stop } = {}) {
  if (!existsSync(path.join(DIST, "index.html"))) return { status: "failed", exitCode: EXIT.failure, lines: ["the UI build is missing at " + DIST] }
  const server = await startUiServer({ engine: createEngine(values, m), distDir: DIST, logDir: path.join(m.stateRoot, "logs", "ui") })
  const plain = server.url.split("#")[0]
  let shown = plain
  if (values["no-open"]) shown = server.url
  else {
    const failed = await openBrowser(m.platform, server.url, m.env)
    if (failed) shown = server.url + " (could not open a browser: " + failed + ")"
  }
  out.write("agenv ui is running at " + shown + "\nPress Ctrl+C to stop.\n")
  await (stop ?? new Promise((resolve) => { process.once("SIGINT", resolve); process.once("SIGTERM", resolve) }))
  await server.close()
  return { status: "satisfied", exitCode: EXIT.ok, lines: ["agenv ui stopped"] }
}
