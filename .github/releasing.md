# Releasing win-hooks

Write it with `git tag -s vX.Y.Z -F <notes> --cleanup=verbatim`, shaped as:

- **Line 1 is an `## ` heading** — this version's one-line title. The release page's own title is always the bare `win-hooks X.Y.Z`, so the heading is where the story goes.
- **Then two or three paragraphs of prose**, saying what changed for the person reading and why it was worth doing.
- **Then the sections, in this order**, each one optional except the last: `### New`, `### Fixed`, `### Also`, `### Install`. The first three are bullets, one line each.
- **A release says only what that release changed.** What win-hooks repairs is the README's to state, and the notes carry one line linking there, directly above `### Install`. Repeating the catalog on every page made a reader scrolling the releases list read the same four bullets five times, and put the product description somewhere it had to be updated in five places to stay true.
- **`### Install` is last**, indented four spaces: a fenced block survives inside a tag message, but indenting is what the signature strip leaves alone.
- **Credit a contribution in plain text** — `thanks to @user (#N)`, never `[@user](url)` or `[#N](url)`. GitHub builds the release page's Contributors list by scanning the body for bare `@mention` and `#issue` autolinks; wrapped in a markdown link they render identically and are counted as nothing, which is how v1.10.0 shipped its only outside contribution uncredited.

**Upgrading the installed copies.** An upgrade removes the version directory every open session loaded its win-hooks hooks from, and those hooks fail until that root is back (CASE-36). Right after upgrading each host's installed copy (`codex plugin marketplace upgrade win-hooks` then `codex plugin add win-hooks@win-hooks`; Claude Code's plugin update), run the new version's patch once, before using any open session:

    node <cache>/win-hooks/win-hooks/<new>/bin/win-hooks.mjs patch

`<cache>` is `~/.codex/plugins/cache` or `~/.claude/plugins/cache`; one run covers both hosts. The report is the check: the first pass lists the old version as `missing root`, the `after repair` pass says `healthy` and lists it as `restored root ... links to <new>`, and replaying an open session's hook, `cmd /c "<cache>\win-hooks\win-hooks\<old>\hooks\run-hook.cmd" win-hooks heal codex --changed-only`, exits 0. A version that never ran a heal carrying CASE-36 was never recorded, so `patch` cannot name it; restart the sessions that run it.

**Fixing a published release.** The tag message and the page are one artifact, so they move together or they drift.

1. `gh workflow disable release` — a force-pushed tag re-triggers `release.yml` at *that tag's* commit, and `npm publish` fails on a version already on the registry.
2. `git tag -s -f vX.Y.Z <commit> -F <notes> --cleanup=verbatim`, with `GIT_COMMITTER_DATE` held to the tag's original `%(taggerdate:raw)`. Assert the text being replaced was found before writing, and that the target commit and the tagger date survived.
3. `git push --force origin vX.Y.Z`, then `gh release edit vX.Y.Z --notes-file <notes>`.
4. `gh workflow enable release`, once `gh run list` shows the push queued nothing.

The proof is a read-back through the API: the tag message with its signature block stripped equals the release body.
