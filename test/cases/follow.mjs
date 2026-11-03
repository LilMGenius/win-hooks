// Task 35's adoption and following as a repeatable case, against a disposable catalog and the
// logging fake package manager (test/fixtures/fake-manager.mjs). Happy: adopting applies the
// approved plan and records the revision, the same revision is a no-op, a compatible update applies
// under compatible-auto, and stop-follow holds after the record is read back. Failure publishes an
// update that adds a permission and an adapter, edits a planned resource locally between plan and
// apply, and tampers with a profile file: none may be applied, and the adoption must still name the
// revision the person approved.
import path from "node:path"
import { pathToFileURL } from "node:url"
import { ROOT } from "../helpers/harness.mjs"

export const name = "follow"
export const tier = "F"

const DRIVER = [
  "const [root, work, variant] = process.argv.slice(1)",
  "const u = (p) => new URL(p, root).href",
  "const fs = await import('node:fs'); const path = await import('node:path')",
  "const { createRegistry } = await import(u('src/adapters.mjs'))",
  "const { openJournal } = await import(u('src/journal.mjs'))",
  "const { indexEntry, loadCatalog } = await import(u('src/profiles/catalog.mjs'))",
  "const { profileBytes } = await import(u('src/profiles/export.mjs'))",
  "const F = await import(u('src/profiles/follow.mjs'))",
  "const { fakeAdapter, world } = await import(u('test/fixtures/fake-manager.mjs'))",
  "const support = { schemaVersion: 1, os: ['windows', 'macos', 'linux'], arch: ['x64', 'arm64'], operations: ['detect'], default: { status: 'unverified', reason: 'case' }, cells: [] }",
  "const registry = createRegistry([fakeAdapter(), fakeAdapter({ id: 'second' })])",
  "const here = { win32: 'windows', darwin: 'macos', linux: 'linux' }[process.platform]",
  "const cat = path.join(work, 'catalog'); fs.mkdirSync(cat, { recursive: true })",
  "const profile = (tools, permissions = ['network']) => ({ schemaVersion: 1, kind: 'public-profile', id: 'sample-setup', creator: 'sample', authorshipKind: 'original', license: 'MIT', intendedWorkflow: 'A sample.', platforms: [{ os: here, arch: process.arch === 'arm64' ? 'arm64' : 'x64' }], tools, settings: {}, permissions, collectionWindow: { maxAgeDays: 30 } })",
  "const publish = (p) => { fs.mkdirSync(path.join(cat, p.id), { recursive: true }); const bytes = Buffer.from(profileBytes(p)); fs.writeFileSync(path.join(cat, p.id, 'profile.json'), bytes); fs.writeFileSync(path.join(cat, 'index.json'), JSON.stringify({ schemaVersion: 1, profiles: [indexEntry({ profile: p, bytes, rel: p.id + '/profile.json', creatorApproved: true, support })] })); return loadCatalog({ registry, support, root: cat })[0] }",
  "const w = world(path.join(work, 'home')); const stateRoot = path.join(w.root, 'state'); const fresh = { ...w.ctx, env: { ...w.ctx.env, PATH: w.fresh + path.delimiter + w.ctx.env.PATH } }",
  "const adopt = async (entry, ctx = w.ctx) => { const plan = await F.planAdoption({ root: cat, entry, registry, support, ctx, stateRoot }); return F.applyAdoption({ entry, adoptionPlan: plan, approval: plan.consent, registry, ctx, stateRoot, journal: openJournal({ stateRoot, home: w.root }) }) }",
  "const out = {}",
  "const v1 = publish(profile([{ id: 'faketool', version: '1.0.0' }]))",
  "out.adopted = (await adopt(v1)).run.exitCode",
  "if (variant === 'happy') {",
  "  out.same = F.followStatus({ stateRoot, root: cat, entry: v1 }).status",
  "  out.samePlan = (await F.planAdoption({ root: cat, entry: v1, registry, support, ctx: fresh, stateRoot })).planned.plan.actions.length",
  "  F.setFollow(stateRoot, 'sample-setup', { policy: 'compatible-auto' })",
  "  const v2 = publish(profile([{ id: 'faketool', version: '2.0.0' }]))",
  "  const s = F.followStatus({ stateRoot, root: cat, entry: v2 })",
  "  out.compatible = { needsConsent: s.needsConsent }",
  "  out.applied = (await adopt(v2, fresh)).run.exitCode",
  "  out.calls = w.calls().map((c) => c.join(' '))",
  "  out.now = F.readAdoption(stateRoot, 'sample-setup').revision.digest === v2.revision.digest",
  "  F.setFollow(stateRoot, 'sample-setup', { following: false })",
  "  out.stopped = F.followStatus({ stateRoot, root: cat, entry: publish(profile([{ id: 'faketool', version: '3.0.0' }])) }).status",
  "} else {",
  "  F.setFollow(stateRoot, 'sample-setup', { policy: 'compatible-auto' })",
  "  const wider = publish(profile([{ id: 'faketool', version: '1.0.0' }, { id: 'second', version: '1.0.0' }], ['network', 'elevate']))",
  "  const s = F.followStatus({ stateRoot, root: cat, entry: wider })",
  "  out.wider = { needsConsent: s.needsConsent, added: s.diff.permissions.added }",
  "  const v2 = publish(profile([{ id: 'faketool', version: '2.0.0' }]))",
  "  const plan = await F.planAdoption({ root: cat, entry: v2, registry, support, ctx: fresh, stateRoot })",
  "  const edit = 'console.log(\"faketool version 1.5.0\")'; fs.writeFileSync(path.join(w.fresh, 'faketool.cjs'), edit); if (process.platform !== 'win32') fs.writeFileSync(path.join(w.fresh, 'faketool'), '#!/usr/bin/env node\\n' + edit)",
  "  const r = await F.applyAdoption({ entry: v2, adoptionPlan: plan, approval: plan.consent, registry, ctx: fresh, stateRoot, journal: openJournal({ stateRoot, home: w.root }) })",
  "  out.edited = { statuses: r.run.results.map((x) => x.status), keptRevision: F.readAdoption(stateRoot, 'sample-setup').revision.digest === v1.revision.digest }",
  "  fs.appendFileSync(path.join(cat, v2.revision.path), ' ')",
  "  try { await F.planAdoption({ root: cat, entry: v2, registry, support, ctx: fresh, stateRoot }); out.tampered = 'planned' } catch (e) { out.tampered = e.code }",
  "}",
  "console.log(JSON.stringify(out))",
].join("\n")

async function drive(ctx, variant) {
  const work = ctx.tmp("work")
  const r = await ctx.run(process.execPath, ["--input-type=module", "-e", DRIVER, pathToFileURL(ROOT + path.sep).href, work, variant], { env: ctx.env(), timeoutMs: 120_000 })
  return JSON.parse(r.stdout.toString().trim().split("\n").pop())
}

export async function happy(ctx) {
  const out = await drive(ctx, "happy")
  ctx.check("adoption-applied", out.adopted === 0, out.adopted)
  ctx.check("same-revision-noop", out.same === "current" && out.samePlan === 0, { same: out.same, actions: out.samePlan })
  ctx.check("compatible-update-applies", out.compatible.needsConsent === false && out.applied === 0 && out.now && out.calls.includes("upgrade faketool --version 2.0.0"), out)
  ctx.check("stop-follow-holds", out.stopped === "stopped", out.stopped)
}

export async function failure(ctx) {
  const out = await drive(ctx, "failure")
  ctx.check("scope-expansion-auto-approved", out.wider.needsConsent === false, out.wider)
  ctx.check("scope-expansion-waits", out.wider.needsConsent === true && out.wider.added.includes("elevate"), out.wider)
  ctx.check("local-edit-overwritten", out.edited.statuses.every((s) => s === "changed"), out.edited)
  ctx.check("local-edit-is-conflict", out.edited.statuses.includes("conflict") && out.edited.keptRevision, out.edited)
  ctx.check("tampered-profile-refused", out.tampered === "digest-mismatch", out.tampered)
  ctx.expectFail(["scope-expansion-auto-approved", "local-edit-overwritten"])
}

