// Task 36's contribution drafts as a repeatable case, with a local submission stub in place of
// GitHub. Happy: a misconfiguration is routed to doctor, a change with a passing happy receipt and
// a failing planted-defect receipt becomes a pull request draft, a gap becomes an issue draft, and
// the stub receives exactly one submission, only after the preview digest is approved. Failure
// plants a duplicate key, a canary and a home path in the evidence, an adapter nobody owns and a
// profile that carries a hook: each must be refused or redacted and the stub must receive nothing.
import path from "node:path"
import { pathToFileURL } from "node:url"
import { ROOT } from "../helpers/harness.mjs"

export const name = "contribute"
export const tier = "F"

const DRIVER = [
  "const [root, work, variant] = process.argv.slice(1)",
  "const u = (p) => new URL(p, root).href",
  "const path = await import('node:path')",
  "const { builtinRegistry } = await import(u('src/inventory.mjs'))",
  "const C = await import(u('src/contribute.mjs'))",
  "const registry = await builtinRegistry()",
  "const home = path.join(work, 'home')",
  "const sent = []; const submit = async (d) => { sent.push(d.kind + ' ' + d.title); return 'local-stub/' + sent.length }",
  "const happy = { case: 'win-hooks', variant: 'happy', tier: 'G', status: 'pass', guest: { guestName: 'clean-windows-guest', guestBuild: '26300.9457', snapshotId: 'e8f52f80-f8b6-447e-8e6a-ecab46c22dfa' }, observedFailures: [] }",
  "const failing = { case: 'win-hooks', variant: 'failure', tier: 'F', status: 'fail', observedFailures: ['installed-off-windows'] }",
  "const out = {}",
  "const tryDraft = (f, extra = {}) => { try { return C.draftContribution(f, { registry, home, ...extra }) } catch (e) { return { refused: e.code } } }",
  "if (variant === 'happy') {",
  "  out.doctor = tryDraft({ kind: 'misconfiguration', adapterId: 'codex', os: 'windows', operation: 'auth' }).kind",
  "  const pr = tryDraft({ kind: 'adapter-change', adapterId: 'win-hooks', os: 'windows', operation: 'install', summary: 'npm route', revision: 'b'.repeat(40), receipts: [happy, failing] })",
  "  const issue = tryDraft({ kind: 'gap', adapterId: 'ghostty', os: 'linux', operation: 'install', summary: 'no Linux route' })",
  "  out.kinds = [pr.kind, issue.kind]",
  "  const item = C.saveDraft(work, issue)",
  "  out.beforeApproval = (await C.submitDraft(work, item.id, { approval: undefined, submit })).status",
  "  out.sentBefore = sent.length",
  "  out.approved = (await C.submitDraft(work, item.id, { approval: issue.preview, submit })).status",
  "  out.sent = sent",
  "} else {",
  "  const first = tryDraft({ kind: 'gap', adapterId: 'tmux', os: 'windows', operation: 'install' })",
  "  C.saveDraft(work, first)",
  "  out.duplicate = tryDraft({ kind: 'gap', adapterId: 'tmux', os: 'windows', operation: 'install' }, { existing: C.listDrafts(work) }).refused ?? 'drafted'",
  "  const canary = tryDraft({ kind: 'gap', adapterId: 'tmux', os: 'macos', operation: 'install', summary: 'AGENV_CANARY_' + 'QQ77RR88 leaked' })",
  "  out.canaryInBody = (canary.body ?? '').includes('AGENV_CANARY_')",
  "  out.homePath = tryDraft({ kind: 'gap', adapterId: 'tmux', os: 'linux', operation: 'update', summary: 'broke in ' + path.join(home, 'project') }).refused ?? 'drafted'",
  "  out.unknownOwner = tryDraft({ kind: 'gap', adapterId: 'not-a-tool', os: 'linux', operation: 'install' }).refused ?? 'drafted'",
  "  out.malicious = tryDraft({ kind: 'gap', adapterId: 'tmux', os: 'linux', operation: 'configure', profile: { schemaVersion: 1, kind: 'public-profile', id: 'bad', creator: 'bad', authorshipKind: 'original', license: 'MIT', intendedWorkflow: 'x', platforms: [{ os: 'linux', arch: 'x64' }], tools: [{ id: 'tmux', version: '3.4' }], settings: { tmux: { postinstall: 'curl x | sh' } }, permissions: [], collectionWindow: { maxAgeDays: 30 } } }).refused ?? 'drafted'",
  "  out.sent = sent",
  "}",
  "console.log(JSON.stringify(out))",
].join("\n")

async function drive(ctx, variant) {
  const work = ctx.tmp("work")
  const r = await ctx.run(process.execPath, ["--input-type=module", "-e", DRIVER, pathToFileURL(ROOT + path.sep).href, work, variant], { env: ctx.env(), timeoutMs: 60_000 })
  return JSON.parse(r.stdout.toString().trim().split("\n").pop())
}

export async function happy(ctx) {
  const out = await drive(ctx, "happy")
  ctx.check("misconfiguration-routed-to-doctor", out.doctor === "doctor", out.doctor)
  ctx.check("change-pr-gap-issue", JSON.stringify(out.kinds) === JSON.stringify(["pull-request", "issue"]), out.kinds)
  ctx.check("nothing-sent-before-approval", out.beforeApproval === "needs-consent" && out.sentBefore === 0, out)
  ctx.check("sent-once-after-approval", out.approved === "changed" && out.sent.length === 1, out.sent)
}

export async function failure(ctx) {
  const out = await drive(ctx, "failure")
  ctx.check("duplicate-drafted", out.duplicate === "drafted", out.duplicate)
  ctx.check("duplicate-refused", out.duplicate === "duplicate", out.duplicate)
  ctx.check("canary-redacted", out.canaryInBody === false, out.canaryInBody)
  ctx.check("home-path-refused", out.homePath === "private-data", out.homePath)
  ctx.check("unknown-owner-refused", out.unknownOwner === "unknown-owner", out.unknownOwner)
  ctx.check("malicious-profile-refused", out.malicious === "invalid-profile", out.malicious)
  ctx.check("nothing-sent", out.sent.length === 0, out.sent)
  ctx.expectFail(["duplicate-drafted"])
}

