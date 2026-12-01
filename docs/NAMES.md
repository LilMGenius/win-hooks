# Names

The names this product retired and what replaced them. `node tools/names/check.mjs` runs LilMSkills:renamechk over every tracked file against this list, and `scripts/verify.ps1 -Mode Repo` fails on a hit, so an old name cannot come back unnoticed.

## Retired names

Every backticked token in this section is a retired name, so the names that replaced them are written plain. A name that an identifier or a file name continues is listed in the forms that continue it.

`vibeghost` `VibeGhost` `Vibeghost` `VIBEGHOST` `vibeghost<rest>` `<rest>VibeGhost` `VIBEGHOST_<rest>` `Arcadia` `spec2img` `$spec2img` `sdd-imagegen` `$sdd-imagegen`

| Retired | Now |
| --- | --- |
| vibeghost, VibeGhost | show-me-the-env, whose command is agenv |
| Arcadia, the product several fixes here came from | Arcadea |
| spec2img, sdd-imagegen | imagegen-sdd, a skill a profile may install |

## Kept phrases

The archived repository and its scripts keep their name where a comment cites them, a fixture holds a profile written under the old name, and the guard against links to private repositories names every slug: `LilMGenius/vibeghost` `vibeghost's` `name: 'vibeghost'` `vibeghost|daedal-games|arcadia|arcadea`.
