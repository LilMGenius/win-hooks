// Task 16's source-linked skills as a repeatable case, through the real CLI. Happy links a
// checkout's skills into two agent homes by directory link and shows a later source edit arriving
// in both without a rerun. Failure puts a person's same-named directory in one home and a file
// where the other home's root should be: linking must fail without a pass line, the person's
// directory must stay byte for byte, and nothing may be reported as linked.
import { execFileSync } from "node:child_process"
import { createHash } from "node:crypto"
import { mkdirSync, readFileSync, readdirSync, realpathSync as jsRealpath, writeFileSync } from "node:fs"
import path from "node:path"
import { ROOT } from "../helpers/harness.mjs"

export const name = "skill-links"
export const tier = "F"
// The native resolver follows a Windows junction to its target, as the linker itself does.
const realpathSync = jsRealpath.native

function checkout(ctx) {
  const repo = path.join(ctx.tmp("checkout"), "repo")
  mkdirSync(path.join(repo, "skills", "alpha"), { recursive: true })
  writeFileSync(path.join(repo, "skills", "alpha", "SKILL.md"), "alpha v1")
  execFileSync("git", ["init", "-q", repo], { windowsHide: true })
  execFileSync("git", ["-C", repo, "add", "skills"], { windowsHide: true })
  return repo
}
const digest = (dir) => { const h = createHash("sha256"); for (const f of readdirSync(dir).sort()) h.update(f + readFileSync(path.join(dir, f))); return h.digest("hex") }

async function link(ctx, repo, homes) {
  const args = [path.join(ROOT, "scripts", "link-skills.mjs"), "--source", path.join(repo, "skills"), ...homes.flatMap((h) => ["--target", h]), "--link-mode", "junction", "--apply"]
  return ctx.run(process.execPath, args, { env: ctx.env(), timeoutMs: 60_000, expectExit: "any" })
}

export async function happy(ctx) {
  const repo = checkout(ctx)
  const homes = [path.join(ctx.tmp("home"), ".agents", "skills"), path.join(ctx.tmp("home2"), ".claude", "skills")]
  const r = await link(ctx, repo, homes)
  ctx.check("linked-with-pass", r.record.exit === 0 && /PASS/.test(r.stdout.toString()), { exit: r.record.exit })
  ctx.check("both-homes-resolve-to-source", homes.every((h) => realpathSync(path.join(h, "alpha")) === realpathSync(path.join(repo, "skills", "alpha"))), null)
  writeFileSync(path.join(repo, "skills", "alpha", "SKILL.md"), "alpha v2")
  ctx.check("source-change-arrives-everywhere", homes.every((h) => readFileSync(path.join(h, "alpha", "SKILL.md"), "utf8") === "alpha v2"), null)
}

export async function failure(ctx) {
  const repo = checkout(ctx)
  const home = path.join(ctx.tmp("home"), ".agents", "skills")
  mkdirSync(path.join(home, "alpha"), { recursive: true })
  writeFileSync(path.join(home, "alpha", "SKILL.md"), "a person's own alpha")
  writeFileSync(path.join(home, "alpha", "notes.md"), "kept")
  const before = digest(path.join(home, "alpha"))
  const blocked = path.join(ctx.tmp("home2"), "skills-root-is-a-file")
  writeFileSync(blocked, "not a directory")
  const r = await link(ctx, repo, [home, blocked])
  ctx.check("linked-with-pass", r.record.exit === 0 && /PASS/.test(r.stdout.toString()), { exit: r.record.exit, stderr: r.stderr.toString().slice(0, 300) })
  ctx.check("person-directory-identical", digest(path.join(home, "alpha")) === before, null)
  ctx.check("both-homes-resolve-to-source", [home].every((h) => { try { return realpathSync(path.join(h, "alpha")) === realpathSync(path.join(repo, "skills", "alpha")) } catch { return false } }), null)
  ctx.check("blocked-root-untouched", readFileSync(blocked, "utf8") === "not a directory", null)
  ctx.expectFail(["linked-with-pass", "both-homes-resolve-to-source"])
}
