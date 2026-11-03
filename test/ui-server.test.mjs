// The loopback contract of the local UI server (task 37, .omo research ui-stack checklist): every
// request must name the exact host, every API call the per-launch secret, every change the exact
// origin and the digest the engine computed; anything else is refused and changes nothing.
import assert from "node:assert/strict"
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs"
import http from "node:http"
import net from "node:net"
import os from "node:os"
import path from "node:path"
import { after, before, describe, test } from "node:test"
import { seoulDay, startUiServer } from "../src/ui/server.mjs"

const tmp = mkdtempSync(path.join(os.tmpdir(), "agenv-ui-"))
const dist = path.join(tmp, "dist")
mkdirSync(path.join(dist, "assets"), { recursive: true })
writeFileSync(path.join(dist, "index.html"), "<!doctype html><title>agenv</title><script type=module src=/assets/app.js></script>")
writeFileSync(path.join(dist, "assets", "app.js"), "export {}")
writeFileSync(path.join(tmp, "outside.txt"), "outside-the-dist")

function fakeEngine() {
  const calls = []
  const digest = "a".repeat(64)
  const rec = (name, value) => async (arg) => { calls.push({ name, arg }); return typeof value === "function" ? value(arg) : value }
  return {
    calls,
    digest,
    status: rec("status", { status: "satisfied", tools: [] }),
    recommendations: rec("recommendations", { recommendations: [] }),
    savePreview: rec("savePreview", { status: "needs-consent", preview: { digest, changes: [] } }),
    saveApply: rec("saveApply", ({ digest: d }) => (d === digest ? { status: "changed", written: ["x"] } : { status: "needs-consent", stale: true, preview: { digest } })),
    loadPlan: rec("loadPlan", { status: "needs-consent", plan: { digest, actions: [] } }),
    loadApply: rec("loadApply", ({ digest: d }) => (d === digest ? { status: "changed", results: [] } : { status: "needs-consent", stale: true, plan: { digest } })),
    journal: rec("journal", { runs: [] }),
    catalog: rec("catalog", { status: "satisfied", entries: [] }),
    adoptPlan: rec("adoptPlan", { status: "needs-consent", plan: { digest, actions: [] } }),
    adoptApply: rec("adoptApply", ({ digest: d }) => (d === digest ? { status: "changed" } : { status: "needs-consent", plan: { digest } })),
    followCheck: rec("followCheck", { status: "satisfied", follow: { status: "current" } }),
    followApply: rec("followApply", ({ digest: d }) => (d === digest ? { status: "changed" } : { status: "needs-consent", plan: { digest } })),
    followSettings: rec("followSettings", { status: "changed" }),
    contributions: rec("contributions", { drafts: [] }),
    contributeSend: rec("contributeSend", ({ digest: d }) => (d === digest ? { status: "changed", ref: "https://example.invalid/1" } : { status: "needs-consent", reason: "stale" })),
    contributeWithdraw: rec("contributeWithdraw", { status: "changed" }),
  }
}

function send(port, { method = "GET", path: p = "/", headers = {}, body, host } = {}) {
  return new Promise((resolve, reject) => {
    const h = { Host: host ?? "127.0.0.1:" + port, ...headers }
    if (body !== undefined && h["Content-Length"] === undefined) h["Content-Length"] = Buffer.byteLength(body)
    const r = http.request({ host: "127.0.0.1", port, method, path: p, headers: h, setHost: false }, (res) => {
      const chunks = []
      res.on("data", (c) => chunks.push(c))
      res.on("end", () => resolve({ status: res.statusCode, headers: res.headers, text: Buffer.concat(chunks).toString("utf8") }))
    })
    r.on("error", reject)
    if (body !== undefined) r.write(body)
    r.end()
  })
}

let server, engine, logDir
const auth = () => ({ Authorization: "Bearer " + server.secret })
const origin = () => "http://127.0.0.1:" + server.port
const post = (p, body, headers = {}) => send(server.port, { method: "POST", path: p, body: typeof body === "string" ? body : JSON.stringify(body), headers: { "Content-Type": "application/json", Origin: origin(), ...auth(), ...headers } })
const mutations = () => engine.calls.filter((c) => /Apply$|^followCheck$|^followSettings$|^contribute(Send|Withdraw)$/.test(c.name))

before(async () => {
  engine = fakeEngine()
  logDir = path.join(tmp, "logs")
  server = await startUiServer({ engine, distDir: dist, logDir })
})
after(async () => { await server.close(); rmSync(tmp, { recursive: true, force: true }) })

describe("binding and host", () => {
  test("listens on 127.0.0.1 with an OS-assigned port", () => {
    assert.equal(server.address.address, "127.0.0.1")
    assert.ok(server.port > 0)
    assert.match(server.url, new RegExp("^http://127\\.0\\.0\\.1:" + server.port + "/#token="))
  })

  test("no non-loopback interface reaches it", async (t) => {
    const ips = Object.values(os.networkInterfaces()).flat().filter((i) => i && i.family === "IPv4" && !i.internal).map((i) => i.address)
    if (!ips.length) return t.skip("this machine has no non-loopback IPv4 interface")
    for (const ip of ips) {
      const err = await new Promise((resolve) => { const s = net.connect({ host: ip, port: server.port }, () => { s.destroy(); resolve(null) }); s.on("error", (e) => resolve(e.code)) })
      assert.ok(err, "connected through " + ip)
    }
  })

  for (const host of ["evil.example", "localhost", "evil.example:PORT", "localhost:PORT", "127.0.0.1:1", "127.0.0.1:PORT.evil.example", "[::1]:PORT", ""]) {
    test("refuses Host " + JSON.stringify(host) + " even for the static page", async () => {
      const before = engine.calls.length
      for (const p of ["/", "/api/status"]) {
        const r = await send(server.port, { path: p, host: host.replace("PORT", server.port), headers: auth() })
        assert.equal(r.status, 421, p)
        assert.ok(!r.text.includes("agenv</title>"))
      }
      assert.equal(engine.calls.length, before)
    })
  }
})

describe("per-launch secret", () => {
  test("the secret has 256 random bits", () => assert.ok(Buffer.from(server.secret, "base64url").length >= 32))

  for (const [label, value] of [["missing", undefined], ["malformed", "Basic abc"], ["wrong", "Bearer " + "x".repeat(43)], ["empty bearer", "Bearer "], ["secret in another scheme", () => "Token " + server.secret]]) {
    test(label + " authorization is refused before the engine runs", async () => {
      const before = engine.calls.length
      const headers = value === undefined ? {} : { Authorization: typeof value === "function" ? value() : value }
      const r = await send(server.port, { path: "/api/status", headers })
      assert.equal(r.status, 401)
      assert.equal(engine.calls.length, before)
      assert.ok(!r.text.includes("satisfied"))
    })
  }

  test("a previous launch's secret is refused", async () => {
    const old = await startUiServer({ engine: fakeEngine(), distDir: dist, logDir: path.join(tmp, "logs-old") })
    const stale = old.secret
    await old.close()
    const r = await send(server.port, { path: "/api/status", headers: { Authorization: "Bearer " + stale } })
    assert.equal(r.status, 401)
    assert.notEqual(stale, server.secret)
  })

  test("the secret in the query string is not accepted", async () => {
    const r = await send(server.port, { path: "/api/status?token=" + server.secret })
    assert.equal(r.status, 401)
  })

  test("the right secret reads status", async () => {
    const r = await send(server.port, { path: "/api/status", headers: auth() })
    assert.equal(r.status, 200)
    assert.equal(JSON.parse(r.text).status, "satisfied")
  })
})

describe("origin and mutations", () => {
  for (const o of [undefined, "null", "http://evil.example", "http://127.0.0.1:1", "http://localhost:PORT", "http://127.0.0.1:PORT.evil.example", "https://127.0.0.1:PORT"]) {
    test("refuses Origin " + JSON.stringify(o) + " on a change", async () => {
      const before = mutations().length
      const headers = { "Content-Type": "application/json", ...auth() }
      if (o !== undefined) headers.Origin = o.replace("PORT", server.port)
      const r = await send(server.port, { method: "POST", path: "/api/save/apply", body: JSON.stringify({ digest: engine.digest }), headers })
      assert.equal(r.status, 403)
      assert.equal(mutations().length, before)
    })
  }

  test("a form-encoded submission is refused", async () => {
    const before = mutations().length
    const r = await post("/api/load/apply", "digest=" + engine.digest, { "Content-Type": "application/x-www-form-urlencoded" })
    assert.equal(r.status, 415)
    assert.equal(mutations().length, before)
  })

  test("an oversized body is refused", async () => {
    const before = mutations().length
    const r = await post("/api/save/apply", JSON.stringify({ digest: engine.digest, pad: "x".repeat(70_000) }))
    assert.equal(r.status, 413)
    assert.equal(mutations().length, before)
  })

  for (const body of ["{", JSON.stringify({}), JSON.stringify({ digest: 5 }), JSON.stringify({ digest: "ZZ" }), JSON.stringify({ digest: "a".repeat(64), approve: true }), JSON.stringify([])]) {
    test("refuses body " + body.slice(0, 30), async () => {
      const before = mutations().length
      const r = await post("/api/save/apply", body)
      assert.equal(r.status, 400)
      assert.equal(mutations().length, before)
    })
  }

  test("a stale digest is passed to the engine as sent and its refusal is a conflict", async () => {
    const stale = "b".repeat(64)
    const r = await post("/api/load/apply", { digest: stale })
    assert.equal(r.status, 409)
    assert.equal(engine.calls.at(-1).name, "loadApply")
    assert.deepEqual(engine.calls.at(-1).arg, { digest: stale })
    assert.equal(JSON.parse(r.text).plan.digest, engine.digest)
  })

  test("the digest the engine computed applies", async () => {
    const r = await post("/api/save/apply", { digest: engine.digest })
    assert.equal(r.status, 200)
    assert.equal(JSON.parse(r.text).status, "changed")
  })
})

describe("no CORS and side-effect-free reads", () => {
  test("a preflight is refused without CORS headers", async () => {
    const r = await send(server.port, { method: "OPTIONS", path: "/api/save/apply", headers: { Origin: "http://evil.example", "Access-Control-Request-Method": "POST" } })
    assert.equal(r.status, 405)
    assert.ok(!Object.keys(r.headers).some((h) => h.startsWith("access-control-")))
  })

  test("no response carries a CORS permission", async () => {
    for (const p of ["/", "/api/status", "/api/save/preview"]) {
      const r = await send(server.port, { path: p, headers: { ...auth(), Origin: "http://evil.example" } })
      assert.ok(!Object.keys(r.headers).some((h) => h.startsWith("access-control-")), p)
    }
  })

  test("GET and HEAD on a change route change nothing", async () => {
    const before = mutations().length
    for (const method of ["GET", "HEAD"]) {
      const r = await send(server.port, { method, path: "/api/load/apply", headers: auth() })
      assert.equal(r.status, 405)
    }
    assert.equal(mutations().length, before)
  })

  test("every read route calls only read operations", async () => {
    const before = mutations().length
    for (const p of ["/api/status", "/api/recommendations", "/api/save/preview", "/api/load/plan", "/api/journal", "/api/catalog", "/api/adopt/plan?profile=sample-setup"]) {
      const r = await send(server.port, { path: p, headers: auth() })
      assert.equal(r.status, 200, p)
    }
    assert.equal(mutations().length, before)
  })

  test("POST on a read route is refused", async () => {
    const r = await post("/api/status", { digest: engine.digest })
    assert.equal(r.status, 405)
  })
})

describe("static files", () => {
  test("the page is served with a restrictive policy and without the secret", async () => {
    const r = await send(server.port, { path: "/" })
    assert.equal(r.status, 200)
    assert.match(r.headers["content-type"], /^text\/html/)
    const csp = r.headers["content-security-policy"]
    for (const d of ["default-src 'none'", "script-src 'self'", "connect-src 'self'", "frame-ancestors 'none'", "base-uri 'none'", "form-action 'none'"]) assert.ok(csp.includes(d), d)
    assert.equal(r.headers["x-frame-options"], "DENY")
    assert.equal(r.headers["x-content-type-options"], "nosniff")
    assert.equal(r.headers["referrer-policy"], "no-referrer")
    assert.ok(!r.text.includes(server.secret))
  })

  test("a script is served as JavaScript", async () => {
    const r = await send(server.port, { path: "/assets/app.js" })
    assert.equal(r.status, 200)
    assert.match(r.headers["content-type"], /^text\/javascript/)
  })

  for (const p of ["/../outside.txt", "/%2e%2e/outside.txt", "/assets/..%2f..%2foutside.txt", "/assets/..%5c..%5coutside.txt", "/..\\outside.txt", "/%00", "//etc/passwd", "/C:/Windows/win.ini"]) {
    test("path " + p + " never leaves the build", async () => {
      const r = await send(server.port, { path: p })
      assert.ok(r.status === 404 || r.status === 400, r.status + " " + p)
      assert.ok(!r.text.includes("outside-the-dist"))
    })
  }
})

describe("server log", () => {
  test("one JSON line per request in the Seoul-day file, without the secret or the body", async () => {
    const marker = "c".repeat(64)
    const file = path.join(logDir, "ui-" + seoulDay(new Date()) + ".jsonl")
    const count = () => readFileSync(file, "utf8").trim().split("\n").length
    await send(server.port, { path: "/api/status", headers: auth() })
    const n = count()
    await post("/api/save/apply", { digest: marker })
    await send(server.port, { path: "/api/status" })
    const lines = readFileSync(file, "utf8").trim().split("\n")
    assert.equal(lines.length, n + 2)
    const [a, b] = lines.slice(-2).map((l) => JSON.parse(l))
    assert.deepEqual([a.method, a.route, a.status, a.outcome], ["POST", "/api/save/apply", 409, "conflict"])
    assert.deepEqual([b.route, b.status, b.outcome, b.error], ["/api/status", 401, "refused", "missing or wrong authorization"])
    assert.ok(typeof a.durationMs === "number" && a.at)
    const all = readdirSync(logDir).map((f) => readFileSync(path.join(logDir, f), "utf8")).join("")
    assert.ok(!all.includes(server.secret))
    assert.ok(!all.includes(marker))
  })

  test("an engine failure is logged with its cause and answered without internals", async () => {
    const broken = { ...fakeEngine(), status: async () => { throw Object.assign(new Error("git exited 128"), { code: "EGIT" }) } }
    const dir = path.join(tmp, "logs-broken")
    const s = await startUiServer({ engine: broken, distDir: dist, logDir: dir })
    try {
      const r = await send(s.port, { path: "/api/status", headers: { Authorization: "Bearer " + s.secret } })
      assert.equal(r.status, 500)
      assert.ok(!r.text.includes("git exited"))
      const line = JSON.parse(readFileSync(path.join(dir, "ui-" + seoulDay(new Date()) + ".jsonl"), "utf8").trim().split("\n").at(-1))
      assert.equal(line.outcome, "error")
      assert.equal(line.error, "EGIT: git exited 128")
    } finally { await s.close() }
  })

  test("Seoul day turns at 15:00 UTC", () => {
    assert.equal(seoulDay(new Date("2026-11-03T14:59:59Z")), "2026-11-03")
    assert.equal(seoulDay(new Date("2026-11-03T15:00:00Z")), "2026-11-04")
  })
})

describe("shutdown", () => {
  test("a closed server accepts no connection", async () => {
    const s = await startUiServer({ engine: fakeEngine(), distDir: dist, logDir: path.join(tmp, "logs-closed") })
    const port = s.port
    await s.close()
    await assert.rejects(send(port, { path: "/" }))
  })
})

describe("profiles", () => {
  test("an adoption plan is read for the one profile named", async () => {
    const r = await send(server.port, { path: "/api/adopt/plan?profile=sample-setup", headers: auth() })
    assert.equal(r.status, 200)
    assert.deepEqual(engine.calls.at(-1), { name: "adoptPlan", arg: "sample-setup" })
  })

  for (const q of ["", "?profile=", "?profile=..%2Fx", "?profile=Sample", "?profile=a&profile=b", "?profile=a&x=1", "?id=a"]) {
    test("adopt plan query " + JSON.stringify(q) + " is refused before the engine runs", async () => {
      const before = engine.calls.length
      const r = await send(server.port, { path: "/api/adopt/plan" + q, headers: auth() })
      assert.equal(r.status, 400)
      assert.equal(engine.calls.length, before)
    })
  }

  test("a query on any other read is refused", async () => {
    const r = await send(server.port, { path: "/api/status?profile=sample-setup", headers: auth() })
    assert.equal(r.status, 400)
  })

  test("adopt and follow apply take exactly a profile and the digest, and a stale one is a conflict", async () => {
    assert.equal((await post("/api/adopt/apply", { profile: "sample-setup", digest: engine.digest })).status, 200)
    assert.deepEqual(engine.calls.at(-1).arg, { profile: "sample-setup", digest: engine.digest })
    assert.equal((await post("/api/follow/apply", { profile: "sample-setup", digest: "b".repeat(64) })).status, 409)
  })

  for (const body of [{ digest: "a".repeat(64) }, { profile: "sample-setup" }, { profile: "sample-setup", digest: "a".repeat(64), approve: true }, { profile: "../x", digest: "a".repeat(64) }]) {
    test("adopt apply refuses " + JSON.stringify(body).slice(0, 50), async () => {
      const before = mutations().length
      assert.equal((await post("/api/adopt/apply", body)).status, 400)
      assert.equal(mutations().length, before)
    })
  }

  test("follow settings take stop or a known policy, one at a time", async () => {
    assert.equal((await post("/api/follow/settings", { profile: "sample-setup", stop: true })).status, 200)
    assert.deepEqual(engine.calls.at(-1).arg, { profile: "sample-setup", stop: true })
    assert.equal((await post("/api/follow/settings", { profile: "sample-setup", policy: "compatible-auto" })).status, 200)
    const before = mutations().length
    for (const body of [{ profile: "sample-setup", policy: "always" }, { profile: "sample-setup", stop: false }, { profile: "sample-setup", stop: true, policy: "review" }, { profile: "sample-setup" }]) assert.equal((await post("/api/follow/settings", body)).status, 400, JSON.stringify(body))
    assert.equal(mutations().length, before)
  })

  test("checking for an update is a change, so it needs the origin", async () => {
    const before = mutations().length
    const r = await send(server.port, { method: "POST", path: "/api/follow/check", body: JSON.stringify({ profile: "sample-setup" }), headers: { "Content-Type": "application/json", ...auth() } })
    assert.equal(r.status, 403)
    assert.equal(mutations().length, before)
    assert.equal((await post("/api/follow/check", { profile: "sample-setup" })).status, 200)
  })
})


describe("contributions", () => {
  const id = "c-0123456789abcdef"
  test("drafts are read without a query", async () => {
    assert.equal((await send(server.port, { path: "/api/contributions", headers: auth() })).status, 200)
    assert.equal(engine.calls.at(-1).name, "contributions")
  })

  test("send takes exactly a draft id and the preview digest, and a stale preview is a conflict", async () => {
    assert.equal((await post("/api/contribute/send", { id, digest: engine.digest })).status, 200)
    assert.deepEqual(engine.calls.at(-1), { name: "contributeSend", arg: { id, digest: engine.digest } })
    assert.equal((await post("/api/contribute/send", { id, digest: "b".repeat(64) })).status, 409)
  })

  test("withdraw takes exactly a draft id", async () => {
    assert.equal((await post("/api/contribute/withdraw", { id })).status, 200)
    assert.deepEqual(engine.calls.at(-1), { name: "contributeWithdraw", arg: { id } })
  })

  for (const body of [{ id: "../c-0123456789abcdef", digest: "a".repeat(64) }, { id: "c-0123", digest: "a".repeat(64) }, { id, digest: "a".repeat(64), head: "main" }, { digest: "a".repeat(64) }]) {
    test("send refuses " + JSON.stringify(body).slice(0, 60), async () => {
      const before = mutations().length
      assert.equal((await post("/api/contribute/send", body)).status, 400)
      assert.equal(mutations().length, before)
    })
  }

  test("a send without the page's origin never reaches the engine", async () => {
    const before = mutations().length
    const r = await send(server.port, { method: "POST", path: "/api/contribute/send", body: JSON.stringify({ id, digest: engine.digest }), headers: { "Content-Type": "application/json", ...auth(), Origin: "http://evil.example" } })
    assert.equal(r.status, 403)
    assert.equal(mutations().length, before)
  })
})

