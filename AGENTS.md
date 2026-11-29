# show-me-the-env agent contract

show-me-the-env (command `agenv`) saves and restores a whole agent and coding environment as one versioned `.agenv` repository. This repository is the product; a person's own environment lives in their `.agenv` repository, never here.

| Fact | Owner |
| --- | --- |
| What the product is and how to install it | [`README.md`](./README.md) |
| Product values: command, data-root variable, `agenv-` task identities, launchers, snapshot defaults, the profile layout a profile may carry | [`manifest.json`](./manifest.json) |
| Which files the package may carry | [`packaging/allowlist.json`](./packaging/allowlist.json), enforced by `scripts/package-check.mjs` |
| Restore, snapshot and verification procedure, failure gates, platform coverage | [`docs/CONTRACT.md`](./docs/CONTRACT.md) |
| Every program the product knows and its support level | [`support.json`](./support.json), rendered into [`docs/SUPPORT-MATRIX.md`](./docs/SUPPORT-MATRIX.md) |
| Restore levels and planned work | [`docs/ROADMAP.md`](./docs/ROADMAP.md) |
| Attaching another machine, what a runner may hold, and `agenv run` | [`docs/MACHINES.md`](./docs/MACHINES.md) |
| What the interim personal repository holds against agenv and the founder's profile, row by row | [`docs/INTERIM-PARITY.md`](./docs/INTERIM-PARITY.md) |

## Working rules

- No personal data enters this repository: no `configs/`, no `secrets/`, no home path, account, token or email beyond the package author. Files come over from the personal repository only through `tools/copy-forward.mjs`, which refuses anything outside its allowlist.
- A profile is read only from the data root a caller names with `-DataRoot <checkout>` or `AGENV_DATA_ROOT`; scripts stop when neither is set and never read one from this repository. CI dry-runs against the synthetic profile in `test/fixtures/profile`, whose values are all invented.
- The package stays `private: true` at version `0.0.0` until the founder reviews and sets the first version; no tag, release or publish happens before that.
- Everything the product registers on a machine (scheduled tasks, services, launchers) is named with the `agenv-` prefix.
- Commit messages follow the form `hooks/commit-msg` checks on every commit and `.github/workflows/commits.yml` on every push.
