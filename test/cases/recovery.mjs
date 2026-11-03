// Task 10's recovery as a repeatable case across real process boundaries. Happy writes two files
// through owned writes in one process and rolls both back in another, judged by file bytes.
// Failure kills a process between a write and its receipt, resumes in a new process, then edits
// one file by hand and rolls back: the crashed run has no receipt, resume settles it without
// writing, and rollback refuses the edited file while keeping both the edit and the original.
import { existsSync, readFileSync, statSync, writeFileSync } from "node:fs"
import path from "node:path"
import { pathToFileURL } from "node:url"
import { ROOT } from "../helpers/harness.mjs"

export const name = "recovery"
export const tier = "F"

const DRIVER = [
  "const [mod, step, dir] = process.argv.slice(1)",
  "const { openJournal } = await import(mod + 'journal.mjs')",
  "const r = await import(mod + 'rollback.mjs')",
  "const path = await import('node:path')",
  "const journal = openJournal({ stateRoot: path.join(dir, 'state'), home: dir })",
  "const stateRoot = path.join(dir, 'state')",
  "const a = path.join(dir, 'a.json'); const b = path.join(dir, 'b.json')",
  "let out = {}",
  "if (step === 'write') { for (const [f, k] of [[a, 'file:a'], [b, 'file:b']]) r.ownedWrite({ journal, stateRoot, runId: 'run', actionId: k, resourceKey: k, file: f, bytes: 'desired ' + k }) }",
  "if (step === 'crash') { r.recordIntent({ journal, stateRoot, runId: 'run', actionId: 'file:a', resourceKey: 'file:a', file: a, bytes: 'desired file:a' }); r.writeAtomic(a, 'desired file:a'); process.exit(9) }",
  "if (step === 'resume') out = r.resume({ journal, runId: 'run' })",
  "if (step === 'rollback') out = r.rollback({ journal, runId: 'run' })",
  "if (step === 'receipts') out = journal.operations().filter((e) => e.type === 'receipt').map((e) => e.resourceKey)",
  "console.log(JSON.stringify(out))",
].join("\n")

async function step(ctx, which, dir, expectExit = 0) {
  const mod = pathToFileURL(path.join(ROOT, "src") + path.sep).href
  const r = await ctx.run(process.execPath, ["--input-type=module", "-e", DRIVER, mod, which, dir], { env: ctx.env(), timeoutMs: 60_000, expectExit })
  const text = r.stdout.toString().trim()
  return text ? JSON.parse(text) : null
}

export async function happy(ctx) {
  const dir = ctx.tmp("happy")
  writeFileSync(path.join(dir, "a.json"), "original a")
  await step(ctx, "write", dir)
  ctx.check("writes-landed", readFileSync(path.join(dir, "a.json"), "utf8") === "desired file:a" && readFileSync(path.join(dir, "b.json"), "utf8") === "desired file:b", null)
  const back = await step(ctx, "rollback", dir)
  ctx.check("rollback-restored-all", back.every((x) => x.status === "changed"), back)
  ctx.check("original-back-created-gone", readFileSync(path.join(dir, "a.json"), "utf8") === "original a" && !existsSync(path.join(dir, "b.json")), null)
}

export async function failure(ctx) {
  const dir = ctx.tmp("failure")
  writeFileSync(path.join(dir, "a.json"), "original a")
  await step(ctx, "crash", dir, 9)
  const receipts = await step(ctx, "receipts", dir)
  ctx.check("interrupted-run-complete", receipts.includes("file:a"), receipts)
  const before = statSync(path.join(dir, "a.json")).mtimeMs
  const resumed = await step(ctx, "resume", dir)
  ctx.check("resume-satisfied", resumed.length === 1 && resumed[0].status === "satisfied", resumed)
  ctx.check("resume-wrote-nothing", statSync(path.join(dir, "a.json")).mtimeMs === before, null)
  writeFileSync(path.join(dir, "a.json"), "edited by a person")
  const back = await step(ctx, "rollback", dir)
  ctx.check("rollback-restored-all", back.every((x) => x.status === "changed"), back)
  ctx.check("person-edit-kept", readFileSync(path.join(dir, "a.json"), "utf8") === "edited by a person", null)
  ctx.check("rollback-copy-kept", back[0]?.copy && readFileSync(back[0].copy, "utf8") === "original a", back[0])
  ctx.expectFail(["interrupted-run-complete", "rollback-restored-all"])
}
