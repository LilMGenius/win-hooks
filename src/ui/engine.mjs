// The UI's view of the engine: the same command functions the CLI calls, with the same roots and
// flags, so a button and its CLI command share one plan, one digest and one result. Reads never
// pass --approve; a change passes the digest the page was shown, and the command refuses it unless
// it equals the digest of the preview it computes now.
import { existsSync } from "node:fs"
import path from "node:path"
import { doctor } from "../commands/doctor.mjs"
import { init } from "../commands/init.mjs"
import { load } from "../commands/load.mjs"
import { save } from "../commands/save.mjs"
import { adopt, follow } from "../commands/adopt.mjs"
import { catalogView } from "../commands/catalog.mjs"
import { builtinRegistry, loadSupport } from "../inventory.mjs"
import { CATALOG_ROOT, CatalogError, loadCatalog } from "../profiles/catalog.mjs"
import { followStatus, readAdoption } from "../profiles/follow.mjs"
import { contribute } from "../commands/contribute.mjs"
import { listDrafts, readDraft } from "../contribute.mjs"

export function createEngine(values, m) {
  const base = { "data-root": values["data-root"], "state-root": values["state-root"], "include-secrets": values["include-secrets"], jobs: values.jobs }
  const dataRoot = values["data-root"] ? path.resolve(values["data-root"]) : m.env.AGENV_DATA_ROOT ? path.resolve(m.env.AGENV_DATA_ROOT) : null
  const session = { dataRoot, includeSecrets: Boolean(values["include-secrets"]), platform: m.platform }
  // An error the command reports with an exit code (no profile, an unusable profile) is a state the
  // page shows, exactly as bin/agenv.mjs prints it; anything else is a server failure.
  const guarded = async (fn) => {
    try { return await fn() } catch (e) {
      if (e.exitCode !== undefined) return { status: "unavailable", exitCode: e.exitCode, error: e.message, lines: [e.message] }
      throw e
    }
  }
  return {
    status: () => guarded(async () => ({ ...(await doctor({ "data-root": base["data-root"] }, m)), session })),
    // init without a data root only reads; with one it would create a profile.
    recommendations: () => guarded(() => init({}, m)),
    savePreview: () => guarded(() => save(base, m)),
    saveApply: ({ digest }) => guarded(() => save({ ...base, approve: digest }, m)),
    loadPlan: () => guarded(() => load(base, m)),
    loadApply: ({ digest }) => guarded(() => load({ ...base, approve: digest }, m)),
    catalog: () => guarded(async () => {
      try {
        const root = m.catalogRoot ?? CATALOG_ROOT
        const entries = loadCatalog({ registry: await builtinRegistry(), support: loadSupport(), root })
        return { status: "satisfied", entries: entries.map((e) => ({ ...catalogView(e, m), adoption: adoptionState(readAdoption(m.stateRoot, e.id)), follow: followState(m.stateRoot, root, e) })) }
      } catch (e) {
        if (e instanceof CatalogError) return { status: "failed", problems: e.problems, lines: e.problems.map((p) => p.entry + ": " + p.code + " - " + p.detail) }
        throw e
      }
    }),
    adoptPlan: (profile) => guarded(() => adopt({ profile }, m)),
    adoptApply: ({ profile, digest }) => guarded(() => adopt({ profile, approve: digest }, m)),
    // agenv follow without --approve: shows an update, and applies it only under compatible-auto when it asks for nothing new.
    followCheck: ({ profile }) => guarded(() => follow({ profile }, m)),
    followApply: ({ profile, digest }) => guarded(() => follow({ profile, approve: digest }, m)),
    followSettings: ({ profile, stop, policy }) => guarded(() => follow({ profile, ...(stop ? { stop: true } : { policy }) }, m)),
    // Drafts agenv contribute wrote, each with the redacted text that would be sent.
    contributions: async () => ({ drafts: listDrafts(m.stateRoot).map((d) => readDraft(m.stateRoot, d.id)).filter(Boolean) }),
    // The only path that sends: agenv contribute --send with the preview the page showed, through the person's gh.
    contributeSend: ({ id, digest }) => guarded(() => contribute({ send: id, approve: digest }, m)),
    contributeWithdraw: ({ id }) => guarded(() => contribute({ withdraw: id }, m)),
    journal: async () => ({ runs: existsSync(path.join(m.stateRoot, "journal")) ? runs(m.journal().operations()) : [] }),
  }
}

// followStatus reads only; a revision whose bytes no longer match its digest is shown as such.
function followState(stateRoot, root, entry) {
  try { const { adoption, ...s } = followStatus({ stateRoot, root, entry }); return s } catch (e) { return { status: "unreadable", reason: e.code ?? e.message } }
}

const adoptionState = (a) => (a ? { revision: a.revision, following: a.following, policy: a.policy, overrides: a.overrides, verification: a.verification } : null)

// One row per run, newest first: what it wrote, what finished and what was rolled back.
export function runs(operations) {
  const byRun = new Map()
  for (const op of operations) {
    if (!op.runId) continue
    const r = byRun.get(op.runId) ?? { runId: op.runId, startedAt: op.at, endedAt: op.at, writes: 0, completed: 0, rolledBack: 0, conflicts: 0, resources: [] }
    r.endedAt = op.at
    if (op.type === "intent") { r.writes++; r.resources.push(op.resourceKey) }
    else if (op.type === "receipt") r.completed++
    else if (op.type === "rollback") { if (op.status === "conflict") r.conflicts++; else r.rolledBack++ }
    byRun.set(op.runId, r)
  }
  return [...byRun.values()].sort((a, b) => String(b.startedAt).localeCompare(String(a.startedAt)))
}
