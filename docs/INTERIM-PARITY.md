# Interim repository parity

Whether the interim personal repository (LilMGenius/vibeghost, `Q` in [lab/retire-interim.mjs](../lab/retire-interim.mjs)) can retire in favour of show-me-the-env and the founder's `.agenv` profile (`S`). Each row is one thing Q holds or does, read on the capture machine on 2026-11-05 against show-me-the-env at the commit named in the Proof column; the receipts sit under `.omo/evidence/` of the checkout that ran them. A Proof naming `claims-audit/` was run again on 2026-11-06 against show-me-the-env at 360fe8d. Rows run in restore order: what is saved, then the secrets, then what runs on the machine, then verification and retirement.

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
| bootstrap lists: npmGlobals, pathEntries, git config, Claude and Codex plugins, MCP servers, ChatGPT connectors, Chrome extensions, skill packages and skill link sources, package lists, VS Code extensions | `agenv save` proposes each list as its owner program or the saved settings file reports it, and `agenv load` plans each missing entry for its owner tool (`src/lists.mjs`); on this machine load found every declared entry present except the noslopdesign skill source, and save proposed no list change. A connector or Chrome extension is planned as a step for a person, a conda environment is never created, and an npm global a selected tool pins is left to that tool | equal | `test/lists.test.mjs`, `test/package-lists.test.mjs`; `claims-audit/load-plan-real.json`, `claims-audit/save-preview-real.json` |
| desktop apps, CPA and opencodex settings, derived artifacts (`~/.re0` copied from npm paperthin, `slides-grab install-runtime`) | desktop apps install through their tool adapters and the settings are read by the cli-proxy-api and opencodex adapters; nothing re-derives the artifacts, so `bootstrap.ps1` step 8b has no agenv counterpart | worse | the exclusion reasons in `COVERAGE` of `src/lists.mjs` |
| `snapshot.ps1` copies whole files | `agenv save` reads each file twice, retries a moving file and blocks a torn save; `snapshot.ps1` now leaves `only` and `omit` entries to it | better | b2ff9bd; `test/save.test.mjs` |

## Secrets

| Q holds or does | S and agenv | Status | Proof |
| --- | --- | --- | --- |
| `secrets/identity.json`, `secrets/logins.json` committed | `held` records in S, saved only with `--include-secrets` into a remote GitHub reports private; byte-identical to Q's | equal | 2b80ae7; `05-save-secrets-approve.json`; sha256 compared again in `claims-audit/parity-reread.txt` |
| `secrets/identity.local.json` kept untracked | kept untracked in S by the `*.local*` ignore `save --create` writes; a save stages only the paths it wrote | equal | d62633f, e85cf92; `git check-ignore` in `claims-audit/parity-reread.txt` |
| GPG secret key as one armored export (a passphrase prompt; an unanswered one wrote a key missing its subkey and exited 0) | `signingKeys`: public keys and owner trust exported by gpg, secret key files copied as they are, still passphrase protected; load imports and requires gpg to list each key | better | 2b80ae7, 718a467, 2a36660; `test/save-secrets.test.mjs`; on a clean guest with the release candidate of b2de30e, gpg lists the signing key and git signs with it, `agenv-dogfood/guest-win11-secrets-7/happy.json` (guest-signing-keys-listed) |
| CPA account files (5 in Q) | the account files the live auth directory holds (4, one of them newer than Q); 2 of Q's are gone from the machine | equal | 29e61c5 stopped request logs entering S; 4 and 4 counted again in `claims-audit/parity-reread.txt` |
| npm `.npmrc`, opencode config with keys | same paths under `secrets/` | equal | `05-save-secrets-approve.json` |
| secrets pushed wherever the remote points | refused unless GitHub reports `origin` private; a public or internal remote, no remote and a `gh` that cannot answer all refuse | better | `test/save-secrets.test.mjs` |

## What runs on the machine

| Q holds or does | S and agenv | Status | Proof |
| --- | --- | --- | --- |
| `vg-cli-proxy-api` hidden logon task, 999/PT1M restart | `agenv-cli-proxy-api` from the product manifest, registered by `repair-service.ps1`; on 2026-11-06 it took port 8317 over from the `vg-` task, which was then unregistered | equal | `vibeghost-retire/cutover-cpa.log`, `cpa-probe.log`; hidden and running, no `vg-` task left, in `claims-audit/parity-reread.txt` |
| `vg-omo-shims` hourly shim repair | `agenv-omo-shims`, same runner, hidden under `conhost --headless`; ran once with exit 0 before the `vg-` task was unregistered | equal | `vibeghost-retire/cutover-omo.log`; the 02:00 run exited 0 and the 03:00 run on 2026-11-06 was ended (0x41306), in `claims-audit/parity-reread.txt` |
| `vg-skill-links` hourly junction pass over the skill checkouts | `agenv-skill-links`, same runner and sources; ran once with exit 0 (109 skills, 0 repairs) before the `vg-` task was unregistered | equal | `vibeghost-retire/cutover-links.log`; last hourly run exit 0 in `claims-audit/parity-reread.txt` |
| skill packages installed by the skills CLI (`skillPackages`, `skillInstall`) | the same lists in S, installed by `agenv load` with the profile's own arguments when the skills lock lacks the source | equal | `test/lists.test.mjs`; `.omo/evidence/agenv-lists/load-plan-real.txt` |
| Desktop `cli-proxy-api-start.cmd` hardlinked from Q | the same launcher in `launchers/`, starting `agenv-cli-proxy-api`, hardlinked onto the Desktop by `copy-desktop-launchers.ps1` | equal | `vibeghost-retire/desktop-launcher.log`; one file, two names, in `claims-audit/parity-reread.txt` |
| restore by `bootstrap.ps1` from a checkout with PowerShell 7 | `agenv load`, a native binary with no Node, Git or checkout, a plan digest and rollback copies; `bootstrap.ps1` still covers the derived artifacts above | better | README Platforms; `guest-win11/happy.json` |

## Verification and retirement

| Q holds or does | S and agenv | Status | Proof |
| --- | --- | --- | --- |
| `verify.ps1 -Mode Live` | the same script against S: 260 of 262 checks pass on 2026-11-06; the two failures are `configs/claude/CLAUDE.md` and `configs/aside/settings.json`, both edited live after the last save | equal | `claims-audit/verify-live.log` |
| load on this machine | `agenv load` against S plans three actions on 2026-11-06: the two files above, and the noslopdesign skill source, whose checkout is gone from the machine | equal | `claims-audit/load-plan-real.json` |
| restore on a clean machine | with `--param secrets=1` and the release candidate of b2de30e, the guest restored from base loaded S at b8e0afa (the profile history was squashed into cee6ef6 on 2026-11-14) end to end on 2026-11-06: 49 settings files and every `secrets/` file written, the signing key 55856558 listed by the gpg git signs with and set as `user.signingkey`, and a second load planned only Bandisoft.Bandizip, whose winget manifest names a hash its download does not match upstream; 24 steps wait for a person (Codex and GitHub sign-ins, WSL, checkouts) | equal | `agenv-dogfood/guest-win11-secrets-7/happy.json` |
| retirement of Q | `lab/retire-interim.mjs` refuses without a founder verdict file (exit 3), archives only on a green verdict whose parity digest matches and whose repository id is Q's, and never deletes | not run | `17-retire-interim-dryrun.json` |
| the global agent memory and its case archive (`configs/claude/CLAUDE.md`, `CASES.md`) | saved and loaded by S; the memory's text still names paths inside Q for identity and machine scripts | worse until repointed | `02-save-create-approve.json` |

