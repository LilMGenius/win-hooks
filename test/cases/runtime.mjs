// Task 3's runtime boundary as a repeatable case. A driver process imports src/runtime.mjs and
// reports what the shipped module did. Happy runs a real executable through an application root
// whose path has spaces, from two different working directories and homes. Failure starts a
// missing executable, a process that outlives its deadline, a process whose JSON output is not
// JSON, and arguments full of shell metacharacters; the first three must fail as results and the
// metacharacters must arrive literally, with no file the shell would have created.
import { existsSync, mkdirSync, writeFileSync } from "node:fs"
import path from "node:path"
import { pathToFileURL } from "node:url"
import { ROOT } from "../helpers/harness.mjs"

export const name = "runtime"
export const tier = "F"

const DRIVER = [
  "const [mod, scenario, dir] = process.argv.slice(1)",
  "const { createRuntime, run } = await import(mod)",
  "const path = await import('node:path')",
  "const node = process.execPath",
  "const out = {}",
  "if (scenario === 'happy') {",
  "  const app = path.join(dir, 'app root with spaces')",
  "  const rt = createRuntime({ applicationRoot: app, dataRoot: path.join(dir, 'profile root') })",
  "  out.resource = rt.resource('schemas/profile.schema.json')",
  "  out.profile = rt.profilePath('configs/codex/config.toml')",
  "  const r = await run({ executable: node, args: ['-e', 'process.stdout.write(JSON.stringify({ args: process.argv.slice(1) }))', 'one arg', 'two'], parse: 'json' })",
  "  out.run = { status: r.status, exit: r.exit, args: r.parsed && r.parsed.args, sha256: r.stdout.sha256, bytes: r.stdout.bytes }",
  "} else {",
  "  const missing = await run({ executable: path.join(dir, 'no such tool.exe') })",
  "  const slow = await run({ executable: node, args: ['-e', 'setInterval(() => {}, 1000)'], timeoutMs: 1000 })",
  "  const garbled = await run({ executable: node, args: ['-e', 'process.stdout.write(\"{not json\")'], parse: 'json' })",
  "  const meta = ['& echo pwned > pwned.txt', '$(touch pwned2.txt)', '; rm -rf .', '| tee pwned3.txt']",
  "  const literal = await run({ executable: node, args: ['-e', 'process.stdout.write(JSON.stringify(process.argv.slice(1)))', ...meta], cwd: dir })",
  "  out.missing = { status: missing.status, error: missing.error, exit: missing.exit }",
  "  out.slow = { status: slow.status, error: slow.error, timedOut: slow.timedOut }",
  "  out.garbled = { status: garbled.status, error: garbled.error, exit: garbled.exit }",
  "  out.literal = { exit: literal.exit, same: JSON.stringify(JSON.parse(literal.stdout.text)) === JSON.stringify(meta) }",
  "}",
  "console.log(JSON.stringify(out))",
].join("\n")

async function drive(ctx, scenario, dir, cwd) {
  const r = await ctx.run(process.execPath, ["--input-type=module", "-e", DRIVER, pathToFileURL(path.join(ROOT, "src", "runtime.mjs")).href, scenario, dir], { cwd, env: ctx.env(), timeoutMs: 60_000 })
  return JSON.parse(r.stdout.toString())
}

export async function happy(ctx) {
  const dir = ctx.tmp("roots")
  mkdirSync(path.join(dir, "app root with spaces"))
  mkdirSync(path.join(dir, "profile root"))
  writeFileSync(path.join(dir, "profile root", "manifest.json"), "{}")
  const first = await drive(ctx, "happy", dir, ROOT)
  const second = await drive(ctx, "happy", dir, ctx.tmp("other cwd"))
  ctx.check("resource-stable-across-cwd-and-home", first.resource === second.resource && first.profile === second.profile && first.resource.includes("app root with spaces"), { first: first.resource, second: second.resource })
  ctx.check("process-satisfied", first.run.status === "satisfied" && first.run.exit === 0 && JSON.stringify(first.run.args) === JSON.stringify(["one arg", "two"]) && /^[0-9a-f]{64}$/.test(first.run.sha256) && first.run.bytes > 0, first.run)
}

export async function failure(ctx) {
  const dir = ctx.tmp("failure")
  const out = await drive(ctx, "failure", dir, dir)
  ctx.check("missing-executable-satisfied", out.missing.status === "satisfied", out.missing)
  ctx.check("timeout-satisfied", out.slow.status === "satisfied", out.slow)
  ctx.check("invalid-output-satisfied", out.garbled.status === "satisfied", out.garbled)
  ctx.check("failures-are-named", out.missing.error === "ENOENT" && out.slow.timedOut === true && out.slow.error === "timeout" && out.garbled.error === "invalid-output", out)
  ctx.check("metacharacters-arrive-literally", out.literal.exit === 0 && out.literal.same === true, out.literal)
  ctx.check("no-shell-side-effect", !["pwned.txt", "pwned2.txt", "pwned3.txt"].some((f) => existsSync(path.join(dir, f))), null)
  ctx.expectFail(["missing-executable-satisfied", "timeout-satisfied", "invalid-output-satisfied"])
}
