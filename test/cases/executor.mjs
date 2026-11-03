// Task 9's executor as a repeatable case, judged from real files and timelines. Happy runs a plan
// of three file actions with --jobs 2 in a driver process: the two independent ones overlap, the
// dependent one waits, and the written bytes match. Failure starts two processes contending for
// one resource, removes a held lock while an action runs and cuts a download short; the run that
// lost its lock must stop, the cut download must deliver nothing, and the contending processes
// must never hold the resource at the same time.
import { createHash } from "node:crypto"
import { existsSync, readFileSync, readdirSync } from "node:fs"
import path from "node:path"
import { pathToFileURL } from "node:url"
import { ROOT } from "../helpers/harness.mjs"

export const name = "executor"
export const tier = "F"

const DRIVER = [
  "const [mod, scenario, dir] = process.argv.slice(1)",
  "const { execute } = await import(mod + 'executor.mjs')",
  "const { digest } = await import(mod + 'canonical.mjs')",
  "const { lockPath, acquire } = await import(mod + 'locks.mjs')",
  "const { download } = await import(mod + 'download.mjs')",
  "const fs = await import('node:fs'); const path = await import('node:path'); const http = await import('node:http'); const { createHash } = await import('node:crypto')",
  "const sleep = (ms) => new Promise((r) => setTimeout(r, ms))",
  "const file = (k) => path.join(dir, k.split(':')[1])",
  "const timeline = []",
  "const adapter = (gate) => ({ async observe(keys) { return Object.fromEntries(keys.map((k) => [k, fs.existsSync(file(k)) ? createHash('sha256').update(fs.readFileSync(file(k))).digest('hex') : null])) }, async apply(a) { const e = { id: a.inputs.name, start: Date.now() }; timeline.push(e); if (gate) await gate(a); await sleep(250); for (const k of a.resourceKeys) fs.writeFileSync(file(k), a.inputs.name); e.end = Date.now(); return { status: 'changed', changedResources: a.resourceKeys } } })",
  "const entry = (name, keys, dependsOn = []) => ({ action: { schemaVersion: 1, actionId: digest({ name }), adapterId: 'files', operation: 'configure', inputs: { name }, resourceKeys: keys, expectedStateDigest: digest(Object.fromEntries(keys.map((k) => [k, null]))) }, dependsOn, requires: 'none', permissions: [], support: 'unverified' })",
  "const out = {}",
  "if (scenario === 'happy') {",
  "  const a = entry('a', ['file:a']); const b = entry('b', ['file:b']); const c = entry('c', ['file:c'], [a.action.actionId, b.action.actionId])",
  "  const r = await execute({ plan: { actions: [a, b, c] }, adapters: { files: adapter() }, jobs: 2, lockRoot: path.join(dir, 'locks') })",
  "  out.statuses = r.results.map((x) => x.status); out.exitCode = r.exitCode; out.timeline = timeline",
  "} else if (scenario === 'contend') {",
  "  const log = path.join(dir, 'contend.log')",
  "  for (let i = 0; i < 3; i++) { const release = await acquire(['file:shared'], { lockRoot: path.join(dir, 'locks') }); fs.appendFileSync(log, process.pid + ' start ' + Date.now() + '\\n'); await sleep(150); fs.appendFileSync(log, process.pid + ' end ' + Date.now() + '\\n'); await release() }",
  "} else if (scenario === 'lost') {",
  "  const lockRoot = path.join(dir, 'locks-lost'); const events = []",
  "  const gate = async (a) => { if (a.inputs.name !== 'first') return; fs.rmSync(lockPath(lockRoot, 'file:first'), { recursive: true, force: true }); for (let i = 0; i < 80 && !events.some((e) => e.type === 'lock-lost'); i++) await sleep(100) }",
  "  const r = await execute({ plan: { actions: [entry('first', ['file:first']), entry('second', ['file:second'])] }, adapters: { files: adapter(gate) }, jobs: 1, lockRoot, onEvent: (e) => events.push(e) })",
  "  out.statuses = r.results.map((x) => x.status); out.stopped = r.stopped",
  "  const body = Buffer.alloc(100000, 1); const sha = createHash('sha256').update(body).digest('hex'); let calls = 0",
  "  const s = http.createServer((req, res) => { calls++; res.writeHead(200, { 'content-length': body.length }); res.write(body.subarray(0, 500)); setTimeout(() => res.destroy(), 10) }); await new Promise((r) => s.listen(0, '127.0.0.1', r))",
  "  try { await download({ url: 'http://127.0.0.1:' + s.address().port + '/x', sha256: sha, cacheDir: path.join(dir, 'cache') }); out.download = 'delivered' } catch (e) { out.download = e.code } finally { s.close() }",
  "  out.downloadCalls = calls",
  "}",
  "console.log(JSON.stringify(out))",
].join("\n")

async function drive(ctx, scenario, dir) {
  const mod = pathToFileURL(path.join(ROOT, "src") + path.sep).href
  const r = await ctx.run(process.execPath, ["--input-type=module", "-e", DRIVER, mod, scenario, dir], { cwd: ROOT, env: ctx.env(), timeoutMs: 90_000 })
  return JSON.parse(r.stdout.toString().trim().split("\n").pop() || "{}")
}
const sha = (f) => createHash("sha256").update(readFileSync(f)).digest("hex")
const overlap = (a, b) => a.start < b.end && b.start < a.end

export async function happy(ctx) {
  const dir = ctx.tmp("happy")
  const out = await drive(ctx, "happy", dir)
  const by = Object.fromEntries(out.timeline.map((e) => [e.id, e]))
  ctx.check("all-changed", JSON.stringify(out.statuses) === JSON.stringify(["changed", "changed", "changed"]) && out.exitCode === 0, out.statuses)
  ctx.check("independent-overlap", overlap(by.a, by.b), out.timeline)
  ctx.check("dependent-waits", by.c.start >= Math.max(by.a.end, by.b.end), out.timeline)
  ctx.check("bytes-written", ["a", "b", "c"].every((n) => sha(path.join(dir, n)) === createHash("sha256").update(n).digest("hex")), null)
}

export async function failure(ctx) {
  const dir = ctx.tmp("failure")
  const [p1, p2] = await Promise.all([drive(ctx, "contend", dir), drive(ctx, "contend", dir)])
  const lines = readFileSync(path.join(dir, "contend.log"), "utf8").trim().split("\n").map((l) => l.split(" "))
  const spans = []
  for (let i = 0; i < lines.length; i += 2) spans.push({ pid: lines[i][0], ok: lines[i][1] === "start" && lines[i + 1]?.[1] === "end" && lines[i + 1]?.[0] === lines[i][0] })
  ctx.check("contended-writes-exclusive", lines.length === 12 && spans.every((s) => s.ok), { lines: lines.length })
  const lost = await drive(ctx, "lost", dir)
  ctx.check("lost-lock-run-completed", lost.statuses?.[1] === "changed", lost)
  ctx.check("no-write-after-lost-lock", !existsSync(path.join(dir, "second")), null)
  ctx.check("interrupted-download-delivered", lost.download === "delivered", { download: lost.download, calls: lost.downloadCalls })
  ctx.check("cut-download-left-nothing", lost.downloadCalls === 3 && (!existsSync(path.join(dir, "cache")) || readdirSync(path.join(dir, "cache")).length === 0), { calls: lost.downloadCalls })
  ctx.expectFail(["lost-lock-run-completed", "interrupted-download-delivered"])
}
