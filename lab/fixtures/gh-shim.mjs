// A stand-in for gh in the retire-interim case (kept outside test/ so node --test never runs it): appends every call to GH_SHIM_LOG and answers
// repo view with GH_SHIM_ID; anything else (an archive included) is recorded and refused.
import { appendFileSync } from "node:fs"

const args = process.argv.slice(2)
if (process.env.GH_SHIM_LOG) appendFileSync(process.env.GH_SHIM_LOG, JSON.stringify(args) + "\n")
if (args[0] === "repo" && args[1] === "view") {
  process.stdout.write(JSON.stringify({ id: process.env.GH_SHIM_ID ?? "", isArchived: false, visibility: "PRIVATE" }) + "\n")
  process.exit(0)
}
process.stderr.write("gh shim: refused " + args.join(" ") + "\n")
process.exit(9)
