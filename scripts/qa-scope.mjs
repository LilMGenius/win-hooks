// The plan's F4 scope-fidelity checks, read from GitHub and the checkouts and written as one report:
//   node scripts/qa-scope.mjs --evidence-dir E --out E/final/scope.md --owner <account> --interim <repository name> --x <X checkout> [--x <another>]
// P is this checkout, <account>/show-me-the-env; Q is the interim repository <account>/<repository name>; S is resolved from
// manifest.json > snapshotDefaults; each X is another checkout, named only to prove it was untouched.
// The account baseline is E/task-43/baseline.json; without it the repositories created after task 43
// started are compared instead, and the report says so. A baseline reconstructed from createdAt
// cannot see a repository deleted since plan start; the report names that limit. P's history must
// start at one parentless root commit, with no commit dated before it (amended 2026-11-04: the root
// is committed seconds before gh repo create, so P's createdAt is later than the root). Exit 1 while
// any check fails.
import { execFileSync } from "node:child_process"
import { existsSync, mkdirSync, readFileSync, readdirSync, realpathSync, statSync, writeFileSync } from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { parseArgs } from "node:util"

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), "..")
const sh = (cmd, args, cwd) => { try { return { ok: true, out: execFileSync(cmd, args, { cwd, encoding: "utf8", windowsHide: true, maxBuffer: 64 << 20 }).trim() } } catch (e) { return { ok: false, out: String(e.stdout ?? "").trim(), err: String(e.stderr ?? e.message).trim().split("\n")[0] } } }
const gh = (...a) => { const r = sh("gh", a); let json = null; try { json = JSON.parse(r.out) } catch {} return { ...r, json } }
const readJson = (f) => { try { return JSON.parse(readFileSync(f, "utf8")) } catch { return null } }

export function scope({ evidenceDir, out, owner, interim, x = [] }) {
  const OWNER = owner
  const P = OWNER + "/show-me-the-env"
  const Q = OWNER + "/" + interim
  const E = path.resolve(evidenceDir)
  const checks = []
  const check = (id, ok, detail) => checks.push({ id, ok: ok === true, detail })
  const baseline = readJson(path.join(E, "task-43", "baseline.json"))
  const t43 = readJson(path.join(E, "task-43", "happy.json"))
  const outcome = readJson(path.join(E, "task-46", "outcome.json"))
  const defaults = readJson(path.join(ROOT, "manifest.json"))?.snapshotDefaults ?? {}
  const p = gh("repo", "view", P, "--json", "visibility,id,createdAt").json
  const q = gh("repo", "view", Q, "--json", "visibility,id,isArchived").json
  const sNames = [defaults.repoName, defaults.repoNameFallback].filter(Boolean).map((n) => OWNER + "/" + n)
  let s = null, sName = null
  for (const n of sNames) { const v = gh("repo", "view", n, "--json", "id,visibility,createdAt"); if (v.ok && v.json) { s = v.json; sName = n; break } }
  const list = gh("repo", "list", OWNER, "--json", "name,id,visibility,createdAt", "--limit", "200").json ?? []
  check("p-private", p?.visibility === "PRIVATE", p)
  check("p-q-distinct", Boolean(p?.id && q?.id) && p.id !== q.id, { p: p?.id, q: q?.id })
  check("s-private-and-listed", s?.visibility === "PRIVATE" && list.some((r) => r.id === s.id), { resolved: sName ?? "none of " + sNames.join(", "), s })
  const since = baseline?.takenAt ?? baseline?.timestamp ?? t43?.started ?? null
  const baseIds = Array.isArray(baseline?.repos) ? new Map(baseline.repos.map((r) => [r.id, r])) : null
  const added = baseIds ? list.filter((r) => !baseIds.has(r.id)) : list.filter((r) => since && r.createdAt > since)
  const changed = baseIds ? [...baseIds.values()].filter((b) => { const now = list.find((r) => r.id === b.id); return !now || now.createdAt !== b.createdAt }) : []
  check("baseline-recorded", Boolean(baseIds), { file: "task-43/baseline.json", repos: baseIds?.size ?? 0, takenAt: baseline?.takenAt ?? null, source: baseline?.source ?? null, fallback: baseIds ? null : "repositories created after " + since })
  const expect = new Set([p?.id, s?.id].filter(Boolean))
  check("only-p-and-s-new", added.length === 2 && added.every((r) => expect.has(r.id)) && changed.length === 0, { added: added.map((r) => r.name + " " + r.id + " " + r.createdAt), changedOrRemoved: changed.map((r) => r.name ?? r.id) })
  const files = sh("git", ["-C", ROOT, "ls-files"]).out.split(/\r?\n/)
  const privatePaths = files.filter((f) => /^(secrets|configs)\//.test(f))
  check("p-no-secrets-or-configs", privatePaths.length === 0, { tracked: files.length, under: privatePaths.slice(0, 10) })
  const commits = sh("git", ["-C", ROOT, "log", "--all", "--format=%H%x09%aI%x09%cI%x09%G?%x09%P"]).out.split(/\r?\n/).filter(Boolean).map((l) => l.split("\t"))
  const roots = commits.filter((c) => !c[4])
  const rootAt = roots.length === 1 ? Math.min(Date.parse(roots[0][1]), Date.parse(roots[0][2])) : NaN
  const early = commits.filter(([, a, c]) => !(Date.parse(a) >= rootAt && Date.parse(c) >= rootAt))
  check("p-one-root-and-nothing-older", roots.length === 1 && early.length === 0, { commits: commits.length, roots: roots.map(([h, a]) => h.slice(0, 7) + " " + a), pCreatedAt: p?.createdAt, earlier: early.slice(0, 5).map(([h, a, c]) => h.slice(0, 7) + " " + a + " " + c) })
  const unsigned = commits.filter(([, , , g]) => !["G", "U"].includes(g))
  check("p-commits-signed", unsigned.length === 0, { unsigned: unsigned.slice(0, 10).map(([h, , , g]) => h.slice(0, 7) + " " + g), total: commits.length })
  for (const dir of x) {
    const st = sh("git", ["-C", dir, "status", "--porcelain"])
    const remote = sh("git", ["-C", dir, "remote", "get-url", "origin"]).out
    check("x-porcelain-empty " + path.basename(dir), st.ok && st.out === "", { remote, lines: st.out ? st.out.split(/\r?\n/).length : 0, error: st.err ?? null })
  }
  if (!x.length) check("x-porcelain-empty", false, { reason: "no X checkout given (--x)" })
  const rel = sh("gh", ["release", "list", "--repo", P])
  const prs = sh("gh", ["pr", "list", "--repo", P, "--state", "all"])
  check("no-releases", rel.ok && rel.out === "", { out: rel.out.slice(0, 200), error: rel.err ?? null })
  check("no-pull-requests", prs.ok && prs.out === "", { out: prs.out.slice(0, 200), error: prs.err ?? null })
  const green = outcome?.branch === "archived"
  check("q-archived-matches-task-46", Boolean(outcome) && q?.isArchived === green, { branch: outcome?.branch ?? null, isArchived: q?.isArchived })
  // Text in the receipts that would cite money or a growth number; each hit is read by a person.
  const hits = []
  const walk = (d) => { for (const n of readdirSync(d)) { const f = path.join(d, n); if (statSync(f).isDirectory()) walk(f); else if (/\.(json|md|txt)$/.test(n) && !f.includes(path.join("final", ""))) { const t = readFileSync(f, "utf8"); const m = t.match(/\b(paid (plan|tier|service)|subscription fee|billing account|\d[\d,.]*\s?(stars|downloads|installs|users))\b/i); if (m) hits.push(path.relative(E, f).replaceAll("\\", "/") + ": " + m[0]) } } }
  walk(E)
  check("no-paid-service-or-growth-number-cited", hits.length === 0, { hits: hits.slice(0, 20) })
  const data = { generatedAt: new Date().toISOString(), head: sh("git", ["-C", ROOT, "rev-parse", "HEAD"]).out, checks }
  if (out) {
    mkdirSync(path.dirname(path.resolve(out)), { recursive: true })
    writeFileSync(out.replace(/\.md$/, "") + ".json", JSON.stringify(data, null, 2) + "\n")
    const limit = baseline?.source?.startsWith("reconstructed") ? ["Limit: the baseline was " + baseline.source + ". A repository created before plan start and deleted since is in neither list, so this check cannot see it.", ""] : []
    writeFileSync(out, ["# F4 scope fidelity", "", "Generated " + data.generatedAt + " by node scripts/qa-scope.mjs at P " + data.head + ".", "", ...limit, "| Check | Result | Detail |", "| --- | --- | --- |", ...checks.map((c) => "| " + c.id + " | " + (c.ok ? "pass" : "**fail**") + " | " + JSON.stringify(c.detail).replaceAll("|", "\\|").slice(0, 400) + " |"), ""].join("\n"))
  }
  return data
}

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const { values } = parseArgs({ options: { "evidence-dir": { type: "string" }, out: { type: "string" }, owner: { type: "string" }, interim: { type: "string" }, x: { type: "string", multiple: true } } })
  if (!values["evidence-dir"] || !values.out || !values.owner || !values.interim) { process.stderr.write("usage: node scripts/qa-scope.mjs --evidence-dir E --out E/final/scope.md --owner <account> --interim <repository name> --x <X checkout>\n"); process.exit(2) }
  const d = scope({ evidenceDir: values["evidence-dir"], out: values.out, owner: values.owner, interim: values.interim, x: (values.x ?? []).map((v) => path.resolve(v)) })
  for (const c of d.checks) process.stdout.write((c.ok ? "pass " : "FAIL ") + c.id + "\n")
  process.exitCode = d.checks.every((c) => c.ok) ? 0 : 1
}

