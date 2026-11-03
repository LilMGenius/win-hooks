import assert from "node:assert/strict"
import { test } from "node:test"
import { codexRouteOf } from "../../adapters/opencodex/adapter.mjs"

test("Codex's next route is read from the keys Codex itself reads", () => {
  assert.equal(codexRouteOf(null).kind, "direct")
  assert.equal(codexRouteOf('model = "gpt"\n[profiles.x]\nopenai_base_url = "http://elsewhere/v1"\n').kind, "direct", "a key inside another table is not the top-level route")
  assert.deepEqual(codexRouteOf('# Auto-injected by opencodex\nopenai_base_url = "http://127.0.0.1:10100/v1"\n'), { kind: "base-url", provider: "openai", baseUrl: "http://127.0.0.1:10100/v1" })
  assert.deepEqual(codexRouteOf('model_provider = "opencodex"\n[model_providers.opencodex]\nbase_url = "http://127.0.0.1:10100/v1" # proxy\n'), { kind: "opencodex", provider: "opencodex", baseUrl: "http://127.0.0.1:10100/v1" })
  assert.equal(codexRouteOf('model_provider = "azure"\n[model_providers.azure]\nbase_url = "https://x/v1"\n').kind, "other-provider")
})
