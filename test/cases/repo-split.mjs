// Task 43's repository-split assertions as a repeatable case. The product repository holds no
// private path, its whole history carries no personal home path or email, the copy-forward tool
// refuses private paths and copies nothing, and the repository is public, as the founder ruled when
// win-hooks became this repository (2026-12-03). Runs on a public clean
// runner without the personal repository: the check that needs it runs only when a checkout is
// passed as --param personal=<path>. Recording the interim id also needs --param interim=<owner/repo>.
import { existsSync, mkdirSync, readdirSync, writeFileSync } from "node:fs"
import path from "node:path"
import { ROOT } from "../helpers/harness.mjs"

export const name = "repo-split"
export const tier = "F"

const PRIVATE_DIRS = ["secrets/", "configs/"]
// Absolute home paths and email addresses. Reserved example domains with every name under them
// (RFC 2606: git@git.example.com), a fixture file named after such an address
// (claude-1-a@example.com.json), .invalid and GitHub noreply addresses are synthetic by definition,
// as are the CI runner's account (any case, 8.3 alias included), the placeholder "name" and agenv,
// the account the validation lab creates in its guests.
const SYNTHETIC_USER = String.raw`(?!<|\{|%|\$|(?:[Rr][Uu][Nn][Nn][Ee][Rr]|[Nn][Aa][Mm][Ee]|agenv)(?![A-Za-z0-9._-]))`
const HOME_PATH = new RegExp(String.raw`[A-Za-z]:\\Users\\${SYNTHETIC_USER}[A-Za-z0-9._-]+|/Users/${SYNTHETIC_USER}[A-Za-z0-9._-]+|/home/${SYNTHETIC_USER}[A-Za-z0-9._-]+`, "g")
const EMAIL = /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g
const SYNTHETIC_EMAIL = /@(?:[a-z0-9-]+\.)*(?:example\.(?:com|org|net)(?:\.(?:json|txt|md|toml|ya?ml))?$|[a-z0-9-]+\.invalid$|users\.noreply\.github\.com$)/i

async function inspect(ctx, repo, { copyTool }) {
  const files = await ctx.run("git", ["-C", repo, "ls-files", "-z"])
  const tracked = files.stdout.toString("utf8").split("\0").filter(Boolean)
  const privatePaths = tracked.filter((p) => PRIVATE_DIRS.some((d) => p.startsWith(d)))
  ctx.check("no-private-paths", files.record.exit === 0 && tracked.length > 0 && privatePaths.length === 0, { tracked: tracked.length, privatePaths })

  // An archive branch, named <what it was>/<yyyymmdd-hhmmss> (win-hooks/20261203-130954), keeps a
  // history as it stood when it ended, here win-hooks' own, public since 2026-03; it is not this
  // product's history.
  const ARCHIVE = "*/[0-9][0-9][0-9][0-9][0-9][0-9][0-9][0-9]-[0-9][0-9][0-9][0-9][0-9][0-9]"
  const hist = await ctx.run("git", ["-C", repo, "log", "--exclude=refs/remotes/origin/" + ARCHIVE, "--exclude=refs/heads/" + ARCHIVE, "--all", "-p", "--format=", "--no-color", "--no-ext-diff"], { timeoutMs: 120_000 })
  const text = hist.stdout.toString("utf8")
  const homes = [...new Set(text.match(HOME_PATH) ?? [])]
  const emails = [...new Set((text.match(EMAIL) ?? []).filter((e) => !SYNTHETIC_EMAIL.test(e)))]
  ctx.check("history-canary-free", hist.record.exit === 0 && hist.stdout.length > 0 && homes.length + emails.length === 0, { homePaths: homes.length, emails: emails.length })

  // A disposable personal repository with a secret and a product file, committed once.
  const fixture = ctx.tmp("personal")
  mkdirSync(path.join(fixture, "secrets"))
  mkdirSync(path.join(fixture, "scripts"))
  writeFileSync(path.join(fixture, "secrets", "token.txt"), "agenv-canary-token\n")
  writeFileSync(path.join(fixture, "scripts", "tool.ps1"), "Write-Output ok\n")
  await ctx.run("git", ["init", "-q", fixture])
  await ctx.run("git", ["-C", fixture, "add", "-A"])
  const commit = await ctx.run("git", ["-C", fixture, "-c", "commit.gpgsign=false", "commit", "-q", "-m", "fixture"])
  ctx.check("fixture-committed", commit.record.exit === 0, null)

  const refusedDest = ctx.tmp("dest-refused")
  const refused = await ctx.run(process.execPath, [copyTool, "--from", fixture, "--rev", "HEAD", "secrets/"], { cwd: refusedDest, expectExit: "any" })
  const traversal = await ctx.run(process.execPath, [copyTool, "--from", fixture, "--rev", "HEAD", "scripts/../secrets/"], { cwd: refusedDest, expectExit: "any" })
  const leftovers = readdirSync(refusedDest)
  ctx.check("copy-refuses-private", refused.record.exit === 2 && traversal.record.exit === 2 && leftovers.length === 0, { exits: [refused.record.exit, traversal.record.exit], leftovers })

  const okDest = ctx.tmp("dest-ok")
  const copied = await ctx.run(process.execPath, [copyTool, "--from", fixture, "--rev", "HEAD", "scripts/"], { cwd: okDest })
  ctx.check("copy-forwards-product", copied.record.exit === 0 && existsSync(path.join(okDest, "scripts", "tool.ps1")) && /^scripts\/tool\.ps1 [0-9a-f]{40}$/m.test(copied.stdout.toString()), { exit: copied.record.exit })
}

async function personalSplit(ctx, repo) {
  const personal = ctx.params.personal
  if (!personal) {
    ctx.notRun("no-shared-history", "no personal repository checkout passed (--param personal=<path>)")
    return
  }
  const roots = await ctx.run("git", ["-C", repo, "rev-list", "--max-parents=0", "HEAD"])
  const root = roots.stdout.toString().trim().split(/\s+/)[0]
  const inPersonal = await ctx.run("git", ["-C", personal, "cat-file", "-e", root + "^{commit}"], { expectExit: "any" })
  ctx.check("no-shared-history", roots.record.exit === 0 && Boolean(root) && inPersonal.record.exit !== 0, { productRoot: root })
  // Q's own repository id, read live, so the retirement of Q (task 46) compares against Q and never
  // against the product repository the receipt also describes.
  const interim = ctx.params.interim
  if (!interim) return ctx.notRun("q-repo-recorded", "pass --param interim=<owner/repo> to record the interim repository id")
  const q = await ctx.run("gh", ["repo", "view", interim, "--json", "id,visibility"], { inheritHome: true, timeoutMs: 30_000, expectExit: "any" })
  const p = await ctx.run("gh", ["repo", "view", "LilMGenius/show-me-the-env", "--json", "id"], { inheritHome: true, timeoutMs: 30_000, expectExit: "any" })
  let qRepo = null
  let pId = null
  try { const j = JSON.parse(q.stdout.toString()); qRepo = { name: interim, id: j.id, visibility: j.visibility, readAt: new Date().toISOString() } } catch {}
  try { pId = JSON.parse(p.stdout.toString()).id } catch {}
  ctx.check("q-repo-recorded", q.record.exit === 0 && /^R_/.test(qRepo?.id ?? "") && qRepo.id !== pId && qRepo.visibility === "PRIVATE", { qRepo, productId: pId })
}

async function visibility(ctx) {
  // A read, so a transient upstream failure or a hang is retried at most twice; measured 2026-11-03, one
  // macOS runner got a GitHub GraphQL 504 that the next run did not, and on 2026-12-03 one Windows run
  // waited out the 30 s limit (qa run 47088658273) where its other runs answered at once.
  let v
  for (let attempt = 0; attempt < 3; attempt++) {
    v = await ctx.run("gh", ["repo", "view", "LilMGenius/show-me-the-env", "--json", "visibility", "-q", ".visibility"], { inheritHome: true, timeoutMs: 30_000, expectExit: "any" })
    if (v.record.exit === 0) break
  }
  if (v.record.exit !== 0 || v.record.error) {
    ctx.inconclusive("gh could not read the repository visibility (exit " + v.record.exit + (v.record.error ? ", " + v.record.error : "") + ")")
    return
  }
  ctx.check("repository-public", v.stdout.toString().trim() === "PUBLIC", { visibility: v.stdout.toString().trim() })
}

export async function happy(ctx) {
  await inspect(ctx, ROOT, { copyTool: path.join(ROOT, "tools", "copy-forward.mjs") })
  await personalSplit(ctx, ROOT)
  await visibility(ctx)
}

// Plants each defect in a disposable clone: a tracked secrets/ file, a home path and two personal
// emails in history (one on a look-alike of a reserved domain), and a copy tool whose allowlist
// admits secrets/. Exactly those checks fail.
export async function failure(ctx) {
  const clone = path.join(ctx.tmp("clone"), "p")
  await ctx.run("git", ["clone", "-q", "--no-hardlinks", ROOT, clone], { timeoutMs: 120_000 })
  mkdirSync(path.join(clone, "secrets"))
  writeFileSync(path.join(clone, "secrets", "api.txt"), "planted\n")
  writeFileSync(path.join(clone, "planted.md"), ["C:", "Users", "plantedperson", "notes"].join("\\") + "\nplanted.person@" + "gmail.com\nplanted@" + "notexample.com\n")
  const tool = path.join(clone, "tools", "copy-forward.mjs")
  const { readFileSync } = await import("node:fs")
  writeFileSync(tool, readFileSync(tool, "utf8").replace('export const ALLOW = [', 'export const ALLOW = ["secrets/", '))
  await ctx.run("git", ["-C", clone, "add", "-A"])
  await ctx.run("git", ["-C", clone, "-c", "commit.gpgsign=false", "-c", "core.hooksPath=/dev/null", "commit", "-q", "--no-verify", "-m", "planted"])
  await inspect(ctx, clone, { copyTool: tool })
  ctx.expectFail(["no-private-paths", "history-canary-free", "copy-refuses-private"])
}
