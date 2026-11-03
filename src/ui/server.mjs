// The local UI server (task 37): serves the built web UI and a JSON API over the same engine the
// CLI uses, on 127.0.0.1 only. The contract follows the loopback checklist in the plan's UI
// research: an OS-assigned port, a per-launch secret delivered in the URL fragment and required
// as a bearer token on every API call, the exact Host on every request, the exact Origin on every
// change, no CORS, reads that change nothing, and changes bound to the digest the engine computed
// for its preview (the engine itself refuses any other digest). Each request writes one JSON line
// to a Seoul-day log file outside git: route, method, status, duration, outcome and error cause,
// never a body, a query or the secret. A process of the same OS user can still read this one's
// memory or the browser's; that is outside what a loopback server can defend.
import { randomBytes, timingSafeEqual } from "node:crypto"
import { appendFileSync, existsSync, mkdirSync, readFileSync, realpathSync, statSync } from "node:fs"
import http from "node:http"
import path from "node:path"

const MAX_BODY = 16 * 1024
const DIGEST = /^[0-9a-f]{64}$/
const TYPES = { ".html": "text/html; charset=utf-8", ".js": "text/javascript; charset=utf-8", ".css": "text/css; charset=utf-8", ".svg": "image/svg+xml", ".png": "image/png", ".ico": "image/x-icon", ".woff2": "font/woff2", ".json": "application/json; charset=utf-8" }
const CSP = "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self' data:; font-src 'self'; connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'"
const SECURITY = { "Content-Security-Policy": CSP, "X-Frame-Options": "DENY", "X-Content-Type-Options": "nosniff", "Referrer-Policy": "no-referrer", "Cross-Origin-Opener-Policy": "same-origin", "Cross-Origin-Resource-Policy": "same-origin", "Cache-Control": "no-store" }

// Reads take no input; each change takes exactly { digest } and answers 409 when the engine
// reports the digest stale, with the engine's current preview so the page can show it.
const READS = { "/api/status": "status", "/api/recommendations": "recommendations", "/api/save/preview": "savePreview", "/api/load/plan": "loadPlan", "/api/journal": "journal" }
const CHANGES = { "/api/save/apply": "saveApply", "/api/load/apply": "loadApply" }

const SEOUL = new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Seoul", year: "numeric", month: "2-digit", day: "2-digit" })
export const seoulDay = (date) => SEOUL.format(date)

class Refusal extends Error {
  constructor(status, message, outcome = "refused") { super(message); this.status = status; this.outcome = outcome }
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    const declared = Number(req.headers["content-length"])
    if (declared > MAX_BODY) { reject(new Refusal(413, "body larger than " + MAX_BODY + " bytes")); req.resume(); return }
    const chunks = []
    let size = 0
    req.on("data", (c) => {
      size += c.length
      if (size > MAX_BODY) { reject(new Refusal(413, "body larger than " + MAX_BODY + " bytes")); req.destroy() } else chunks.push(c)
    })
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")))
    req.on("error", reject)
  })
}

function parseChange(text) {
  let body
  try { body = JSON.parse(text) } catch { throw new Refusal(400, "body is not JSON") }
  if (!body || typeof body !== "object" || Array.isArray(body)) throw new Refusal(400, "body must be an object")
  const keys = Object.keys(body)
  if (keys.length !== 1 || keys[0] !== "digest" || typeof body.digest !== "string" || !DIGEST.test(body.digest)) throw new Refusal(400, "body must be exactly { digest: <64 hex> }")
  return body.digest
}

export async function startUiServer({ engine, distDir, logDir, host = "127.0.0.1" }) {
  const secret = randomBytes(32).toString("base64url")
  const expected = Buffer.from("Bearer " + secret)
  const root = realpathSync(distDir)
  let port = 0

  const log = (entry) => {
    try {
      mkdirSync(logDir, { recursive: true })
      appendFileSync(path.join(logDir, "ui-" + seoulDay(new Date(entry.at)) + ".jsonl"), JSON.stringify(entry) + "\n")
    } catch {}
  }

  const authorized = (req) => {
    const given = Buffer.from(String(req.headers.authorization ?? ""))
    return given.length === expected.length && timingSafeEqual(given, expected)
  }

  function staticFile(pathname) {
    let decoded
    try { decoded = decodeURIComponent(pathname) } catch { throw new Refusal(400, "bad path encoding") }
    if (decoded.includes("\0") || decoded.includes("\\") || decoded.startsWith("//") || decoded.split("/").includes("..")) throw new Refusal(404, "not found")
    const rel = decoded === "/" ? "index.html" : decoded.slice(1)
    const file = path.resolve(root, rel)
    if (!file.startsWith(root + path.sep)) throw new Refusal(404, "not found")
    if (!existsSync(file) || !statSync(file).isFile() || !realpathSync(file).startsWith(root + path.sep)) throw new Refusal(404, "not found")
    return { file, type: TYPES[path.extname(file)] ?? "application/octet-stream" }
  }

  async function handle(req, res, entry) {
    if (req.headers.host !== host + ":" + port) throw new Refusal(421, "unexpected Host")
    // A preflight is never answered with permissions, so no other origin may call the API.
    if (!["GET", "HEAD", "POST"].includes(req.method)) throw new Refusal(405, "method not allowed")
    const url = new URL(req.url, "http://" + host + ":" + port)
    const pathname = url.pathname
    if (!pathname.startsWith("/api/")) {
      entry.route = "static"
      if (req.method !== "GET" && req.method !== "HEAD") throw new Refusal(405, "method not allowed")
      const { file, type } = staticFile(req.url.split("?")[0])
      const bytes = readFileSync(file)
      res.writeHead(200, { ...SECURITY, "Content-Type": type, "Content-Length": bytes.length })
      res.end(req.method === "HEAD" ? undefined : bytes)
      return "ok"
    }
    const read = READS[pathname]
    const change = CHANGES[pathname]
    entry.route = read || change ? pathname : "unknown"
    if (!read && !change) throw new Refusal(404, "not found")
    if (!authorized(req)) throw new Refusal(401, "missing or wrong authorization")
    if (read) {
      if (req.method !== "GET") throw new Refusal(405, "method not allowed")
      return send(res, 200, await engine[read]())
    }
    if (req.method !== "POST") throw new Refusal(405, "method not allowed")
    if (req.headers.origin !== "http://" + host + ":" + port) throw new Refusal(403, "unexpected Origin")
    if (String(req.headers["content-type"] ?? "").split(";")[0].trim() !== "application/json") throw new Refusal(415, "content type must be application/json")
    const digest = parseChange(await readBody(req))
    const out = await engine[change](digest)
    if (out?.status === "needs-consent") { send(res, 409, out); return "conflict" }
    return send(res, out?.status === "changed" || out?.status === "satisfied" ? 200 : 422, out)
  }

  function send(res, status, body) {
    const bytes = Buffer.from(JSON.stringify(body))
    res.writeHead(status, { ...SECURITY, "Content-Type": "application/json; charset=utf-8", "Content-Length": bytes.length })
    res.end(bytes)
    return status === 200 ? "ok" : "failed"
  }

  const server = http.createServer(async (req, res) => {
    const started = performance.now()
    const entry = { at: new Date().toISOString(), method: req.method, route: "unknown", status: 0, durationMs: 0, outcome: "ok" }
    try {
      entry.outcome = await handle(req, res, entry)
    } catch (e) {
      const refusal = e instanceof Refusal
      entry.outcome = refusal ? e.outcome : "error"
      entry.error = refusal ? e.message : (e.code ? e.code + ": " : "") + e.message
      if (!res.headersSent) send(res, refusal ? e.status : 500, { error: refusal ? e.message : "the engine failed; see the server log" })
    } finally {
      entry.status = res.statusCode
      entry.durationMs = Math.round((performance.now() - started) * 10) / 10
      log(entry)
    }
  })
  server.requestTimeout = 300_000
  await new Promise((resolve, reject) => { server.once("error", reject); server.listen({ host, port: 0, exclusive: true }, resolve) })
  const address = server.address()
  port = address.port
  return {
    secret,
    port,
    address,
    url: "http://" + host + ":" + port + "/#token=" + secret,
    close: () => new Promise((resolve) => { server.closeAllConnections?.(); server.close(() => resolve()) }),
  }
}
