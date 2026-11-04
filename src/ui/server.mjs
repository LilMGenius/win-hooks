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

// Reads take no body; only the adoption plan takes one query value, the catalog profile id. Each
// change takes exactly the keys its route declares, every value checked, and answers 409 when the
// engine reports its digest stale, with the engine's current preview so the page can show it.
const PROFILE = /^[a-z0-9][a-z0-9-]{0,63}$/
const READS = { "/api/status": "status", "/api/recommendations": "recommendations", "/api/save/preview": "savePreview", "/api/load/plan": "loadPlan", "/api/journal": "journal", "/api/catalog": "catalog", "/api/adopt/plan": "adoptPlan", "/api/contributions": "contributions" }
const TAKES_PROFILE = new Set(["/api/adopt/plan"])
const digestOnly = { digest: (v) => typeof v === "string" && DIGEST.test(v) }
const profileDigest = { profile: (v) => typeof v === "string" && PROFILE.test(v), ...digestOnly }
const draftId = (v) => typeof v === "string" && /^c-[0-9a-f]{16}$/.test(v)
const CHANGES = {
  "/api/save/apply": ["saveApply", [digestOnly]],
  "/api/load/apply": ["loadApply", [digestOnly]],
  "/api/adopt/apply": ["adoptApply", [profileDigest]],
  "/api/follow/apply": ["followApply", [profileDigest]],
  "/api/follow/check": ["followCheck", [{ profile: profileDigest.profile }]],
  "/api/contribute/send": ["contributeSend", [{ id: draftId, ...digestOnly }]],
  "/api/contribute/withdraw": ["contributeWithdraw", [{ id: draftId }]],
  "/api/follow/settings": ["followSettings", [{ profile: profileDigest.profile, stop: (v) => v === true }, { profile: profileDigest.profile, policy: (v) => v === "review" || v === "compatible-auto" }]],
}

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

// A body matches when it has exactly one shape's keys and every value passes that shape's check.
function parseChange(text, shapes) {
  let body
  try { body = JSON.parse(text) } catch { throw new Refusal(400, "body is not JSON") }
  if (!body || typeof body !== "object" || Array.isArray(body)) throw new Refusal(400, "body must be an object")
  const keys = Object.keys(body).sort()
  const fits = (shape) => keys.join() === Object.keys(shape).sort().join() && keys.every((k) => shape[k](body[k]))
  if (!shapes.some(fits)) throw new Refusal(400, "body must be exactly one of " + shapes.map((sh) => "{ " + Object.keys(sh).join(", ") + " }").join(" or "))
  return body
}

function profileQuery(url, allowed) {
  const entries = [...url.searchParams]
  if (!allowed) { if (entries.length || url.search) throw new Refusal(400, "this route takes no query"); return undefined }
  if (entries.length !== 1 || entries[0][0] !== "profile" || !PROFILE.test(entries[0][1])) throw new Refusal(400, "name exactly one catalog profile as ?profile=<id>")
  return entries[0][1]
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
    } catch {
      // A log line that cannot be written never stops the request it describes.
    }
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
    const [change, shapes] = CHANGES[pathname] ?? []
    entry.route = read || change ? pathname : "unknown"
    if (!read && !change) throw new Refusal(404, "not found")
    if (!authorized(req)) throw new Refusal(401, "missing or wrong authorization")
    if (read) {
      if (req.method !== "GET") throw new Refusal(405, "method not allowed")
      const profile = profileQuery(url, TAKES_PROFILE.has(pathname))
      return send(res, 200, await (profile === undefined ? engine[read]() : engine[read](profile)))
    }
    if (req.method !== "POST") throw new Refusal(405, "method not allowed")
    if (req.headers.origin !== "http://" + host + ":" + port) throw new Refusal(403, "unexpected Origin")
    if (String(req.headers["content-type"] ?? "").split(";")[0].trim() !== "application/json") throw new Refusal(415, "content type must be application/json")
    const body = parseChange(await readBody(req), shapes)
    const out = await engine[change](body)
    if (out?.status === "needs-consent" && body.digest) { send(res, 409, out); return "conflict" }
    return send(res, ["changed", "satisfied", "needs-consent"].includes(out?.status) ? 200 : 422, out)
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
