// lazycodex needs the catalog opencodex writes when a profile routes Codex through opencodex, so in a
// load that installs both it runs after opencodex; a direct profile never gets opencodex added.
import assert from "node:assert/strict"
import { test } from "node:test"

async function plan(ids) {
  const L = await import("../../src/lifecycle.mjs")
  const { builtinRegistry } = await import("../../src/inventory.mjs")
  const registry = await builtinRegistry()
  const absent = (id) => ({ id, installed: false, executable: null, route: null, candidates: [], ambiguities: [] })
  const inventory = { tools: [...registry.ids()].map(absent) }
  const profile = { tools: ids.map((id) => ({ id, version: registry.get(id).defaultVersion })) }
  const ctx = { platform: "linux", arch: "x64", home: "/srv/agenv-test", env: { PATH: "" }, freshWhich: async () => null }
  return new Map((await L.planTools({ registry, profile, inventory, ctx })).map((e) => [e.id, e]))
}

test("lazycodex runs after opencodex when the same load installs it", async () => {
  const p = await plan(["codex", "lazycodex", "opencodex"])
  assert.ok(p.get("lazycodex").after.includes("opencodex"), JSON.stringify(p.get("lazycodex").after))
})

test("a profile without opencodex never gets it for lazycodex", async () => {
  const p = await plan(["codex", "lazycodex"])
  assert.equal(p.has("opencodex"), false)
  assert.equal(p.get("lazycodex").after.includes("opencodex"), false)
})
