# show-me-the-env agent contract

show-me-the-env (command `agenv`) saves and restores a whole agent and coding environment as one versioned `.agenv` repository. This repository is the product; a person's own environment lives in their `.agenv` repository, never here.

agenv owns the portable profile schema, tool pins and versioned restore tooling; personal profiles and deployment images belong to their consumers.

| Fact | Owner |
| --- | --- |
| What the product is and how to install it | [`README.md`](./README.md) |
| Product values: command, data-root variable, `agenv-` task identities, launchers, snapshot defaults, the profile layout a profile may carry | [`manifest.json`](./manifest.json) |
| Which files the package may carry | [`packaging/allowlist.json`](./packaging/allowlist.json), enforced by `scripts/package-check.mjs` |
| Restore, snapshot and verification procedure, failure gates, platform coverage | [`docs/CONTRACT.md`](./docs/CONTRACT.md) |
| Updates, npm lifecycle payload replay, skill links on this machine and on the runners | [`docs/UPDATES.md`](./docs/UPDATES.md) |
| Runtime boundary preflight, Windows-hosted provider from WSL, complete review evidence | [`docs/RUNTIME-PREFLIGHT.md`](./docs/RUNTIME-PREFLIGHT.md) |
| Every program the product knows and its support level | [`support.json`](./support.json), rendered into [`docs/SUPPORT-MATRIX.md`](./docs/SUPPORT-MATRIX.md) |
| Restore levels and planned work | [`docs/ROADMAP.md`](./docs/ROADMAP.md) |
| Keeping ignored ledgers, evidence and notes in the profile | [`docs/IGNORED.md`](./docs/IGNORED.md) |
| Attaching another machine, what a runner may hold, and `agenv run` | [`docs/MACHINES.md`](./docs/MACHINES.md) |
| Queued agent sessions on the runners: the fleet settings, the queue and state files, each decision and its test, the model rule and the model routes | [`docs/QUEUE.md`](./docs/QUEUE.md) |
| What the interim personal repository holds against agenv and the founder's profile, row by row | [`docs/INTERIM-PARITY.md`](./docs/INTERIM-PARITY.md) |

## Working rules

- No personal data enters this repository: no `configs/`, no `secrets/`, no home path, account, token or email beyond the package author. Files come over from the personal repository only through `tools/copy-forward.mjs`, which refuses anything outside its allowlist.
- A profile is read only from the data root a caller names with `-DataRoot <checkout>` or `AGENV_DATA_ROOT`; scripts stop when neither is set and never read one from this repository. CI dry-runs against the synthetic profile in `test/fixtures/profile`, whose values are all invented.
- Every version is published to npm as `show-me-the-env`: the `npm` job of `.github/workflows/release.yml` publishes the tag the release job just made through npm trusted publishing, with provenance, and nothing is published by hand or with a token. Its version follows main from the first commit (founder ruling 2026-12-03): `tools/release/release.mjs` counts the Conventional Commit types since the last tag (feat raises the minor, fix and perf the patch, a breaking change the minor below 1.0), and `.github/workflows/release.yml` has daedal-ping[bot] write the `chore(release): v<version>` commit, its tag and its GitHub Release while the repository variable `RELEASES_ENABLED` is `true`.
- This product is built to be opened to everyone, so it is written for a stranger who installs it on machines that are not the author's. No value of one person, household or company's machines (a name, handle, mail address, host name, network address, key file name, user name, path into a home folder or a local evidence folder) appears in code, defaults, tests, fixtures, docs, skills or commit messages: such a value comes from an argument, from discovery, or from the person's own configuration, and its shape is documented in [`docs/MACHINES.md`](./docs/MACHINES.md). Tests use invented values (reserved example domains, documentation or clearly synthetic addresses). One module owns each operation, and a second place that needs it asks the owner. This repository never links to a private repository by URL or by checkout path. `scripts/openness-check.mjs` enforces the shapes in `verify.ps1` and CI, against the counts in `scripts/openness-baseline.json` that may only fall; the owner also runs it with `--needles <file>` made from their own records, and that file never enters a repository. Search the history with the `paperthin:deid` skill before pushing a unit.
- Everything the product registers on a machine (scheduled tasks, services, launchers) is named with the `agenv-` prefix.
- Commit messages follow the form `hooks/commit-msg` checks on every commit and `.github/workflows/commits.yml` on every push. `main` takes signed commits by fast-forward only: a repository ruleset refuses deleting it, a force push and an unsigned commit, so a commit that must change is fixed by a new commit, never by rewriting `main`.
