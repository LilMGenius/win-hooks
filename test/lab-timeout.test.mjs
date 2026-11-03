import assert from "node:assert/strict"
import { test } from "node:test"
import { guestExit } from "../lab/backends/hyperv.mjs"
import { parseTimeout } from "../lab/driver.mjs"

test("a guest command the watchdog killed has no exit code and says it timed out", () => {
  assert.deepEqual(guestExit({ code: 0, timedOut: true }), { exit: null, timedOut: true })
  assert.deepEqual(guestExit({ code: 1, timedOut: true }), { exit: null, timedOut: true })
  assert.deepEqual(guestExit({ code: 0, timedOut: false }), { exit: 0, timedOut: false })
  assert.deepEqual(guestExit({ code: 255, timedOut: false }), { exit: 255, timedOut: false })
})

test("lab run takes a whole-millisecond timeout from one second to one hour", () => {
  assert.equal(parseTimeout(undefined), 80_000)
  assert.equal(parseTimeout("300000"), 300_000)
  for (const bad of ["0", "999", "3600001", "1.5", "abc", ""]) assert.throws(() => parseTimeout(bad), /--timeout-ms/)
})
