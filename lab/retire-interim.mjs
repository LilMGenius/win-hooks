// Plan task 46: retire the interim personal repository (Q) by archiving it,
// and only on a green verdict the founder's own migration session recorded. Archiving is one-way,
// so every gate refuses before anything reaches GitHub, in this order:
//   1. no verdict file (or one that cannot be read)       exit 3  refused: no founder verdict
//   2. verdict other than green                            exit 4  refused: red verdict
//   3. parityDigest disagrees with the ledger on disk      exit 4  refused: parity digest mismatch
//   4. the live repository id is not the recorded Q id     exit 4  refused: foreign repository id
//   5. no --archive <Q id> naming that same recorded id    exit 3  refused: archive not confirmed
// Only then: gh repo archive <repo> --yes (repository named explicitly, never the current one),
// followed by gh repo view <repo> --json isArchived,visibility,pushedAt, which must report archived
// with the visibility it had before. The branch taken is written to --outcome either way. Nothing
// here deletes a repository, changes its visibility or rewrites its history.
//
//   node lab/retire-interim.mjs --verdict <migration-verdict.json> --recorded-id <Q id>
//     --repo <owner/name of Q> [--archive <Q id>] [--outcome <outcome.json>] [--gh-shim <file.mjs>]
//   --q-receipt <task-43 happy.json> in place of --recorded-id reads the Q id task 43 recorded
//   (qRepo.id, or the repo-split case's q-repo-recorded check), never that receipt's repo.id,
//   which names the product repository.
//
// --gh-shim runs node <file.mjs> in place of gh, so fixtures can answer and record every call; the
// founder's session never passes it.
import { spawnSync } from "node:child_process"
import { createHash } from "node:crypto"
import { existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { parseArgs } from "node:util"

const sha256 = (file) => createHash("sha256").update(readFileSync(file)).digest("hex")

function ghRunner(shim) {
  return (args) => {
    const r = shim
      ? spawnSync(process.execPath, [shim, ...args], { encoding: "utf8", windowsHide: true, timeout: 120_000 })
      : spawnSync("gh", args, { encoding: "utf8", windowsHide: true, timeout: 120_000 })
    return { exit: r.status, stdout: r.stdout ?? "", stderr: r.stderr ?? "" }
  }
}

const refused = (exit, reason, branch, detail) => ({ exit, reason, branch, detail, archiveCalled: false })

// Decides and, on the fully gated green branch only, archives. gh(args) returns { exit, stdout }.
export function retire({ verdictPath, recordedId, repo, confirm, gh }) {
  if (!repo) return refused(3, "no-repo", "refused: no repository named", { need: "--repo <owner/name of Q>" })
  if (!verdictPath || !existsSync(verdictPath)) return refused(3, "no-verdict", "refused: no founder verdict", { verdictPath })
  let v
  try { v = JSON.parse(readFileSync(verdictPath, "utf8")) } catch (e) { return refused(3, "no-verdict", "refused: no founder verdict", { verdictPath, unreadable: e.message }) }
  if (v?.verdict !== "green") return refused(4, "red-verdict", "refused: red verdict", { verdict: v?.verdict ?? null, session: v?.session ?? null, recordedAt: v?.recordedAt ?? null })
  const ledger = v.parityReceipt ? path.resolve(path.dirname(verdictPath), v.parityReceipt) : null
  const onDisk = ledger && existsSync(ledger) ? sha256(ledger) : null
  if (!onDisk || onDisk !== v.parityDigest) return refused(4, "parity-digest-mismatch", "refused: parity digest mismatch", { parityReceipt: ledger, recorded: v.parityDigest ?? null, onDisk })
  const view = gh(["repo", "view", repo, "--json", "id,isArchived,visibility"])
  let live = null
  try { live = JSON.parse(view.stdout) } catch {}
  if (view.exit !== 0 || !recordedId || live?.id !== recordedId) return refused(4, "foreign-id", "refused: foreign repository id", { repo, recordedId: recordedId ?? null, liveId: live?.id ?? null, ghExit: view.exit })
  if (confirm !== recordedId) return refused(3, "not-confirmed", "refused: archive not confirmed", { repo, need: "--archive " + recordedId })
  if (live.isArchived === true) return { exit: 0, reason: "already-archived", branch: "archived", detail: { repo, before: live }, archiveCalled: false }
  const command = ["repo", "archive", repo, "--yes"]
  const archived = gh(command)
  const after = gh(["repo", "view", repo, "--json", "isArchived,visibility,pushedAt"])
  let a = null
  try { a = JSON.parse(after.stdout) } catch {}
  const ok = archived.exit === 0 && a?.isArchived === true && a?.visibility === live.visibility
  return { exit: ok ? 0 : 1, reason: ok ? "archived" : "archive-failed", branch: ok ? "archived" : "archive failed", detail: { repo, command: ["gh", ...command], archiveExit: archived.exit, before: live, after: a }, archiveCalled: true }
}

// The Q repository id a task-43 receipt recorded: its qRepo field, or the q-repo-recorded check of
// the repo-split case receipt.
export function recordedQId(file) {
  const j = JSON.parse(readFileSync(file, "utf8"))
  return j.qRepo?.id ?? j.checks?.find((c) => c.id === "q-repo-recorded" && c.ok)?.detail?.qRepo?.id ?? null
}

export function main(argv) {
  const { values } = parseArgs({ args: argv, options: { verdict: { type: "string" }, "recorded-id": { type: "string" }, "q-receipt": { type: "string" }, repo: { type: "string" }, archive: { type: "string" }, outcome: { type: "string" }, "gh-shim": { type: "string" } } })
  const recordedId = values["recorded-id"] ?? (values["q-receipt"] && existsSync(values["q-receipt"]) ? recordedQId(values["q-receipt"]) : undefined)
  const result = retire({ verdictPath: values.verdict && path.resolve(values.verdict), recordedId, repo: values.repo, confirm: values.archive, gh: ghRunner(values["gh-shim"] && path.resolve(values["gh-shim"])) })
  const outcome = { task: 46, decidedAt: new Date().toISOString(), ...result }
  if (values.outcome) { mkdirSync(path.dirname(path.resolve(values.outcome)), { recursive: true }); writeFileSync(values.outcome, JSON.stringify(outcome, null, 2) + "\n") }
  process.stdout.write(JSON.stringify(outcome) + "\n")
  return result.exit
}

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) process.exitCode = main(process.argv.slice(2))
