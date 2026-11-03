// Registered guests live in the lab root outside any repository, beside their disks.
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs"
import os from "node:os"
import path from "node:path"

export function labRoot() {
  if (process.env.AGENV_LAB_ROOT) return path.resolve(process.env.AGENV_LAB_ROOT)
  if (process.platform === "win32") return path.join(process.env.SystemDrive ? process.env.SystemDrive + "\\" : "C:\\", "agenv-lab")
  return path.join(os.homedir(), ".agenv-lab")
}

const file = () => path.join(labRoot(), "guests.json")

export function listGuests() {
  if (!existsSync(file())) return []
  return JSON.parse(readFileSync(file(), "utf8")).guests ?? []
}

export function getGuest(name) {
  return listGuests().find((g) => g.name === name) ?? null
}

export function saveGuest(record) {
  return writeGuests([...listGuests().filter((g) => g.name !== record.name), record]) && record
}

export function removeGuest(name) {
  return writeGuests(listGuests().filter((g) => g.name !== name))
}

function writeGuests(guests) {
  guests.sort((a, b) => a.name.localeCompare(b.name))
  mkdirSync(labRoot(), { recursive: true })
  const tmp = file() + ".tmp"
  writeFileSync(tmp, JSON.stringify({ guests }, null, 2) + "\n")
  renameSync(tmp, file())
  return true
}
