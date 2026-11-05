# Interim repository parity

Whether the interim personal repository (LilMGenius/vibeghost, `Q` in [lab/retire-interim.mjs](../lab/retire-interim.mjs)) can retire in favour of show-me-the-env and the founder's `.agenv` profile (`S`). Each row is one thing Q holds or does, read on the capture machine on 2026-11-05 against show-me-the-env at the commit named in the Proof column; the receipts sit in `.omo/evidence/agenv-dogfood/` of the checkout that ran them. Rows run in restore order: what is saved, then the secrets, then what runs on the machine, then verification and retirement.

Status: **equal** S holds or does the same, **better** S does more or does it more safely, **worse** S does less, **missing** S does not do it.

## What is saved

| Q holds or does | S and agenv | Status | Proof |
| --- | --- | --- | --- |
| `configs/` settings files for Codex, Claude Code, opencodex, omo, CPA, Gemini, Kiro, VS Code, Windows Terminal, gh, PowerShell, WSL, Aside (manifest `files`) | the same 27 files from `adapters/profile-files.json`, captured by `agenv save` after an approved digest | equal | `01-save-create-preview.json`, `02-save-create-approve.json` (43 paths) |
| `jsonExtracts`: `~/.claude.json` mcpServers only, Aside settings without device and payment fields | `only` and `omit` on the same entries; load writes those fields into the live file and keeps the rest | equal | `test/save.test.mjs`; 4fa055a fixed a reread that dropped `omit` |
| Codex agents (4 named) and rules (`dirs`) | `configs/codex/agents` whole and `configs/codex/rules` | equal | `02-save-create-approve.json` |
| `configs/conda/.condarc` | not declared by any adapter; the file is absent on this machine | missing | `agenv save` preview lists no conda path |
| `configs/gnupg/gpg-agent.conf` (pinentry program, cache TTLs) | refused by rule as a path inside the key store | missing | `src/save.mjs` `NEVER`; c7fe908 |
| `configs/cli-proxy-api/cli-proxy-api-service-launcher.vbs` | the same launcher ships with the product as `launchers/cli-proxy-api-service-launcher.vbs`; `verify.ps1` and `repair-service.ps1` read it there, so a profile never carries it | better | `test/cpa-launcher.test.mjs` |
| bootstrap lists: npmGlobals, pathEntries, git config, Claude and Codex plugins, MCP servers, ChatGPT connectors, Chrome extensions, skill packages and skill link sources, package lists, VS Code extensions | `agenv save` proposes each list as its owner program or the saved settings file reports it, and `agenv load` plans each missing entry for its owner tool (`src/lists.mjs`); on this machine load found every declared entry present except the noslopdesign skill source, and save proposed no list change. A connector or Chrome extension is planned as a step for a person, a conda environment is never created, and an npm global a selected tool pins is left to that tool | equal | `test/lists.test.mjs`; `.omo/evidence/agenv-lists/load-plan-real.txt`, `save-preview-real.txt` |
| desktop apps, CPA and opencodex settings, derived artifacts (`~/.re0` copied from npm paperthin, `slides-grab install-runtime`) | desktop apps install through their tool adapters and the settings are read by the cli-proxy-api and opencodex adapters; nothing re-derives the artifacts, so `bootstrap.ps1` step 8b has no agenv counterpart | worse | the exclusion reasons in `COVERAGE` of `src/lists.mjs` |
| `snapshot.ps1` copies whole files | `agenv save` reads each file twice, retries a moving file and blocks a torn save; `snapshot.ps1` now leaves `only` and `omit` entries to it | better | b2ff9bd; `test/save.test.mjs` |

## Secrets

| Q holds or does | S and agenv | Status | Proof |
| --- | --- | --- | --- |
| `secrets/identity.json`, `secrets/logins.json` committed | `held` records in S, saved only with `--include-secrets` into a remote GitHub reports private; byte-identical to Q's | equal | 2b80ae7; `05-save-secrets-approve.json`; sha256 compared |
| `secrets/identity.local.json` kept untracked | kept untracked in S by the `*.local*` ignore `save --create` writes; a save stages only the paths it wrote | equal | d62633f, e85cf92; `git status --ignored` shows `!!` |
| GPG secret key as one armored export (a passphrase prompt; an unanswered one wrote a key missing its subkey and exited 0) | `signingKeys`: public keys and owner trust exported by gpg, secret key files copied as they are, still passphrase protected; load imports and requires gpg to list each key | better | 2b80ae7, 718a467, 2a36660; `test/save-secrets.test.mjs` |
| CPA account files (5 in Q) | the account files the live auth directory holds (4, one of them newer than Q); 2 of Q's are gone from the machine | equal | 29e61c5 stopped request logs entering S |
| npm `.npmrc`, opencode config with keys | same paths under `secrets/` | equal | `05-save-secrets-approve.json` |
| secrets pushed wherever the remote points | refused unless GitHub reports `origin` private; a public or internal remote, no remote and a `gh` that cannot answer all refuse | better | `test/save-secrets.test.mjs` |

## What runs on the machine

| Q holds or does | S and agenv | Status | Proof |
| --- | --- | --- | --- |
| `vg-cli-proxy-api` hidden logon task, 999/PT1M restart | `agenv-cli-proxy-api` from the product manifest, registered by `repair-service.ps1`; on 2026-11-06 it took port 8317 over from the `vg-` task, which was then unregistered | equal | `vibeghost-retire/cutover-cpa.log`, `cpa-probe.log` |
| `vg-omo-shims` hourly shim repair | `agenv-omo-shims`, same runner, hidden under `conhost --headless`; ran once with exit 0 before the `vg-` task was unregistered | equal | `vibeghost-retire/cutover-omo.log` |
| `vg-skill-links` hourly junction pass over the skill checkouts | `agenv-skill-links`, same runner and sources; ran once with exit 0 (109 skills, 0 repairs) before the `vg-` task was unregistered | equal | `vibeghost-retire/cutover-links.log` |
| skill packages installed by the skills CLI (`skillPackages`, `skillInstall`) | the same lists in S, installed by `agenv load` with the profile's own arguments when the skills lock lacks the source | equal | `test/lists.test.mjs`; `.omo/evidence/agenv-lists/load-plan-real.txt` |
| Desktop `cli-proxy-api-start.cmd` hardlinked from Q | the same launcher in `launchers/`, starting `agenv-cli-proxy-api`, hardlinked onto the Desktop by `copy-desktop-launchers.ps1` | equal | `vibeghost-retire/desktop-launcher.log` |
| restore by `bootstrap.ps1` from a checkout with PowerShell 7 | `agenv load`, a native binary with no Node, Git or checkout, a plan digest and rollback copies; `bootstrap.ps1` still covers the derived artifacts above | better | README Platforms; `guest-win11/happy.json` |

## Verification and retirement

| Q holds or does | S and agenv | Status | Proof |
| --- | --- | --- | --- |
| `verify.ps1 -Mode Live` | the same script against S: 260 of 262 checks pass; the two failures are the live global memory edited after the last save and a Vercel audit, both outside this product | equal | `vibeghost-retire/verify-live-1.log` |
| load on this machine | `agenv load --include-secrets` against S: nothing to do | equal | `10-load-dryrun-zero.json` |
| restore on a clean machine | the same case without secrets passed on 2026-11-04 (every saved file written, a second load left only planned gaps); with `--param secrets=1` and the release candidate of a05f2a3 the guest planned the load (exit 3, every tool and secret file listed) and the 10-minute case limit stopped the apply, and a rerun with a 2-hour limit stalled when Hyper-V's PowerShell Direct session to the guest broke | worse until the secrets run finishes | `agenv-execution/task-45/live-windows/happy.json`; `guest-win11/happy.json` |
| retirement of Q | `lab/retire-interim.mjs` refuses without a founder verdict file (exit 3), archives only on a green verdict whose parity digest matches and whose repository id is Q's, and never deletes | not run | `17-retire-interim-dryrun.json` |
| the global agent memory and its case archive (`configs/claude/CLAUDE.md`, `CASES.md`) | saved and loaded by S; the memory's text still names paths inside Q for identity and machine scripts | worse until repointed | `02-save-create-approve.json` |

