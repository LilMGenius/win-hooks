#!/usr/bin/env node
// Copies product files from the personal environment repository into this one, by allowlist,
// from a committed revision only, so uncommitted or private files never cross over.
//   node tools/copy-forward.mjs --from <personal repo> --rev <sha> <path>...
// Prints one "<path> <blob sha>" line per file for the commit body. Exits 2 and copies
// nothing when any requested path falls outside the allowlist.
import { execFileSync } from "node:child_process"
import { mkdirSync, writeFileSync, realpathSync } from "node:fs"
import path from "node:path"
import { parseArgs } from "node:util"
import { fileURLToPath } from "node:url"

export const ALLOW = ["scripts/", "launchers/", "skills/", "references/", "docs/", "hooks/", ".github/", "support.json", ".gitattributes"]

export function allowed(p) {
  const n = p.replaceAll("\\", "/").replace(/^\.\//, "")
  if (n.split("/").includes("..")) return false
  return ALLOW.some((a) => (a.endsWith("/") ? n.startsWith(a) : n === a))
}

export function copyForward({ from, rev, paths, to = process.cwd() }) {
  const refused = paths.filter((p) => !allowed(p))
  if (refused.length) throw Object.assign(new Error("outside the product allowlist: " + refused.join(", ")), { code: 2 })
  const git = (...a) => execFileSync("git", ["-C", from, ...a], { maxBuffer: 1 << 28 })
  const lines = git("ls-tree", "-r", rev, "--", ...paths).toString().split("\n").filter(Boolean)
  const out = []
  for (const line of lines) {
    const [meta, file] = line.split("\t")
    const [mode, type, sha] = meta.split(" ")
    if (type !== "blob" || !allowed(file)) continue
    const dest = path.join(to, file)
    mkdirSync(path.dirname(dest), { recursive: true })
    writeFileSync(dest, git("cat-file", "blob", sha), { mode: mode === "100755" ? 0o755 : 0o644 })
    out.push(file + " " + sha)
  }
  return out
}

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const { values, positionals } = parseArgs({ options: { from: { type: "string" }, rev: { type: "string" } }, allowPositionals: true })
  if (!values.from || !values.rev || positionals.length === 0) { console.error("usage: copy-forward.mjs --from <repo> --rev <sha> <path>..."); process.exit(2) }
  try { for (const l of copyForward({ from: values.from, rev: values.rev, paths: positionals })) console.log(l) }
  catch (e) { console.error(e.message); process.exit(e.code === 2 ? 2 : 1) }
}
