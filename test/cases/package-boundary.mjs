// Task 1's package boundary as a repeatable case. The payload npm would publish equals
// packaging/allowlist.json, carries no profile data, and every profile-reading entrypoint stops
// when no data root is named. The failure variant plants a nested canary, an escaping symlink
// and a tracked private file in a disposable clone; exactly the checks naming them must fail.
import { execFileSync } from "node:child_process"
import { mkdirSync, readdirSync, writeFileSync } from "node:fs"
import path from "node:path"
import { ROOT } from "../helpers/harness.mjs"

export const name = "package-boundary"
export const tier = "F"

async function boundary(ctx, repo) {
  const r = await ctx.run(process.execPath, [path.join(repo, "scripts", "package-check.mjs"), "--root", repo], { expectExit: "any", timeoutMs: 120_000 })
  const out = r.stdout.toString()
  ctx.check("boundary-clean", r.record.exit === 0 && /package boundary ok/.test(out), { exit: r.record.exit })
  ctx.check("no-nested-canary", !/planted canary in payload/.test(out), null)
  ctx.check("no-symlink-escape", !/symlink escapes the package root/.test(out), null)
  ctx.check("no-tracked-private", !/private path in payload/.test(out), null)
  ctx.check("no-tarball-written", !readdirSync(repo).some((f) => f.endsWith(".tgz")), null)
}

async function dataRoot(ctx, repo) {
  const bare = await ctx.run("pwsh", ["-NoProfile", "-File", path.join(repo, "scripts", "bootstrap.ps1"), "-DryRun"], { cwd: repo, env: ctx.env(), expectExit: "any", timeoutMs: 120_000 })
  ctx.check("bootstrap-refuses-without-data-root", bare.record.exit === 1 && /no profile data root/.test(bare.stdout.toString() + bare.stderr.toString()), { exit: bare.record.exit })
  const fixture = await ctx.run("pwsh", ["-NoProfile", "-File", path.join(repo, "scripts", "bootstrap.ps1"), "-DryRun", "-DataRoot", path.join(repo, "test", "fixtures", "profile")], { cwd: repo, env: ctx.env(), timeoutMs: 120_000 })
  // The task registration line prints only on Windows, so the portable proof is the result line
  // and the header naming the fixture as the data root.
  const said = fixture.stdout.toString()
  ctx.check("bootstrap-dry-runs-fixture-profile", fixture.record.exit === 0 && /BOOTSTRAP OK/.test(said) && /data=\S*fixtures[\\/]profile/.test(said), { exit: fixture.record.exit, bootstrapOk: /BOOTSTRAP OK/.test(said) })
}

export async function happy(ctx) {
  await boundary(ctx, ROOT)
  await dataRoot(ctx, ROOT)
}

export async function failure(ctx) {
  const clone = path.join(ctx.tmp("clone"), "p")
  await ctx.run("git", ["clone", "-q", "--no-hardlinks", ROOT, clone], { timeoutMs: 120_000 })
  mkdirSync(path.join(clone, "scripts", "deep", "nested"), { recursive: true })
  writeFileSync(path.join(clone, "scripts", "deep", "nested", "data.json"), JSON.stringify({ token: "AGENV_CANARY_" + "P4Q8R2S6" }) + "\n")
  mkdirSync(path.join(clone, "scripts", "configs"), { recursive: true })
  writeFileSync(path.join(clone, "scripts", "configs", "settings.json"), "{}\n")
  await ctx.run("git", ["-C", clone, "add", "-A"])
  const blob = execFileSync("git", ["-C", clone, "hash-object", "-w", "--stdin"], { input: "../../outside/secret.txt" }).toString().trim()
  await ctx.run("git", ["-C", clone, "update-index", "--add", "--cacheinfo", "120000," + blob + ",scripts/escape"])
  await boundary(ctx, clone)
  await dataRoot(ctx, clone)
  ctx.expectFail(["boundary-clean", "no-nested-canary", "no-symlink-escape", "no-tracked-private"])
}
