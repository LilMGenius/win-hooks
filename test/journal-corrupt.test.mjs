// Only a crash's torn last line is skipped; a corrupt journal line before it is an error.
import assert from "node:assert/strict"
import { appendFileSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import os from "node:os"
import path from "node:path"
import { test } from "node:test"
import { openJournal } from "../src/journal.mjs"

const scratch = (t) => { const d = mkdtempSync(path.join(os.tmpdir(), "agenv-catches-")); t.after(() => rmSync(d, { recursive: true, force: true })); return d }

test("journal: a torn last line is skipped, a corrupt line before it is an error naming the file and line", (t) => {
  const root = scratch(t)
  const j = openJournal({ stateRoot: root, home: root })
  j.operation({ type: "intent", id: 1 })
  j.operation({ type: "receipt", id: 1 })
  const file = path.join(j.dir, "operations.jsonl")
  appendFileSync(file, '{"type":"intent","id":')
  assert.deepEqual(j.operations().map((e) => e.type), ["intent", "receipt"])
  writeFileSync(file, '{"type":"intent","id":1}\n{"type":"rec\n{"type":"receipt","id":1}\n')
  assert.throws(() => j.operations(), (e) => e.code === "journal-corrupt" && e.message.includes(file) && /line 2/.test(e.message))
})
