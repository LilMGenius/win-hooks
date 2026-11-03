#!/usr/bin/env node
// Summarizes the agenv ui server log for one Seoul day: requests per route and status, median and
// 95th-percentile latency, and every error and refusal cause with its count.
//   node scripts/ui-logs.mjs [--dir <log dir>] [--day YYYY-MM-DD]
// The default directory is <state root>/logs/ui and the default day is today in Seoul.
import { existsSync, readFileSync, realpathSync } from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { parseArgs } from "node:util"
import { defaultStateRoot } from "../src/collect.mjs"
import { seoulDay } from "../src/ui/server.mjs"

const percentile = (sorted, p) => (sorted.length ? sorted[Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1)] : null)
const counted = (list) => [...list.reduce((m, k) => m.set(k, (m.get(k) ?? 0) + 1), new Map())].map(([cause, count]) => ({ cause, count })).sort((a, b) => b.count - a.count)

export function summarize(lines) {
  const entries = []
  let unreadable = 0
  for (const l of lines) {
    if (!l.trim()) continue
    try { entries.push(JSON.parse(l)) } catch { unreadable++ }
  }
  const byRoute = new Map()
  for (const e of entries) {
    const key = e.method + " " + e.route
    const r = byRoute.get(key) ?? { route: key, durations: [], statuses: {} }
    r.durations.push(e.durationMs)
    r.statuses[e.status] = (r.statuses[e.status] ?? 0) + 1
    byRoute.set(key, r)
  }
  const routes = [...byRoute.values()].map((r) => {
    const d = r.durations.sort((a, b) => a - b)
    return { route: r.route, requests: d.length, statuses: r.statuses, p50Ms: percentile(d, 50), p95Ms: percentile(d, 95) }
  }).sort((a, b) => b.requests - a.requests)
  return {
    requests: entries.length,
    unreadable,
    routes,
    errors: counted(entries.filter((e) => e.outcome === "error").map((e) => e.error ?? "no cause recorded")),
    refusals: counted(entries.filter((e) => e.outcome === "refused").map((e) => e.error ?? "no cause recorded")),
  }
}

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const { values } = parseArgs({ options: { dir: { type: "string" }, day: { type: "string" } }, strict: true })
  const dir = path.resolve(values.dir ?? path.join(defaultStateRoot(process.env), "logs", "ui"))
  const day = values.day ?? seoulDay(new Date())
  const file = path.join(dir, "ui-" + day + ".jsonl")
  const lines = existsSync(file) ? readFileSync(file, "utf8").split("\n") : []
  process.stdout.write(JSON.stringify({ day, file, ...summarize(lines) }, null, 2) + "\n")
  if (!existsSync(file)) process.exitCode = 1
}
