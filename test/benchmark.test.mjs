import assert from "node:assert/strict"
import { test } from "node:test"
import { decide, summarize, validate } from "../scripts/benchmark.mjs"

const PH = ["start", "init", "doctor", "load-plan", "consent", "load-apply", "noop", "save-preview", "save-apply", "auth"]
const run = (cohort, ms, outcome = "o1", extra = {}) => ({ cohort, phases: Object.fromEntries(PH.map((p) => [p, { ms: p === "auth" || p === "consent" ? 0 : ms, exit: 0 }])), totalMs: ms * 8, interventions: 2, downloadBytes: 0, extracted: cohort === "cold", outcome, ...extra })
const report = (jobs, cohortRuns) => ({ schema: "agenv-benchmark/1", jobs, platform: "linux", runs: cohortRuns, stats: summarize(cohortRuns) })

test("median and p95 are read from every run, never one", () => {
  const s = summarize([10, 20, 30, 40, 100].map((ms) => run("warm", ms)))
  assert.equal(s.warm.total.n, 5)
  assert.equal(s.warm.total.median, 240)
  assert.equal(s.warm.total.p95, 800)
  assert.equal(s.warm["load-apply"].median, 30)
})

test("a report with one run per cohort, a mislabeled cache or a missing auth or consent time is invalid", () => {
  assert.deepEqual(validate(report(1, [run("warm", 10), run("warm", 11)])), [])
  assert.match(validate(report(1, [run("warm", 10)])).join(), /warm has 1 run/)
  assert.match(validate(report(1, [run("warm", 10), run("warm", 11, "o1", { extracted: true })])).join(), /labeled warm but extracted/)
  const noAuth = run("warm", 10); delete noAuth.phases.auth
  assert.match(validate(report(1, [noAuth, run("warm", 11)])).join(), /lacks the auth phase/)
  assert.match(validate(report(1, [run("warm", 10), run("warm", 11, "o2")])).join(), /warm runs ended in 2 different outcomes/)
})

test("four jobs become the default only with equal outcomes, a lower median and at most 5% worse p95 in every cohort", () => {
  const serial = report(1, [10, 10, 10].map((ms) => run("warm", ms)))
  const faster = report(4, [8, 8, 8].map((ms) => run("warm", ms)))
  assert.equal(decide([[serial, faster]]).adopt, true)
  assert.equal(decide([[serial, report(4, [10, 10, 10].map((ms) => run("warm", ms)))]]).adopt, false)
  assert.equal(decide([[serial, report(4, [8, 8, 8].map((ms) => run("warm", ms, "o2")))]]).adopt, false)
  const tail = report(4, [...Array(18).fill(5), 40, 40].map((ms) => run("warm", ms)))
  assert.equal(decide([[report(1, Array(20).fill(10).map((ms) => run("warm", ms))), tail]]).adopt, false)
  assert.equal(decide([[serial, faster], [serial, report(4, [12, 12, 12].map((ms) => run("warm", ms)))]]).adopt, false)
})
