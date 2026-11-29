# Keeping the files git ignores

Some of what a person writes lives in files a repository's ignore rules leave out: a task ledger, evidence from a test run, scratch notes. They exist on one machine only. `agenv ignored` copies the ones you choose into your profile, which is your own private repository, and puts them back on another machine.

## Use

- `agenv ignored --root <folder> [--root <folder>]... [--class <names>] [--classes <file>]` lists what it would copy and a digest and writes nothing. `--approve <digest>` writes exactly that. Repositories are found under each root, up to four folders deep.
- `agenv ignored --restore --root <folder>...` lists what is missing on this machine and a digest; `--approve <digest>` puts it back. A file that already exists and differs is kept as it is and reported.
- `--data-root <profile>` (or `AGENV_DATA_ROOT`) names the profile. Copies go to `ignored/<repository path under its root>/<file>` beside `ignored/manifest.json`, a list of `{ path, class, bytes, sha256 }` with relative paths only. Nothing is sent anywhere: publishing the profile is your own git push.

## Classes

A class is a name and a list of file patterns. A pattern without a slash matches a file name at any depth; with a slash it starts at the repository root, `**` crosses folders and `*` does not. The defaults are `ledger` (`TODO*.md`, `PLAN*.md`), `evidence` (`evidence/**`, `**/evidence/**`) and `notes` (`NOTES*.md`, `notes/**`, `scratch/**`). `--classes <file>` replaces them with a JSON object such as `{ "memos": ["memo/*.md"] }`, and `--class ledger,notes` uses only the named ones. A broad class on a large machine can match a lot (an evidence folder of screenshots), so look at the counts before approving.

## What is never copied

Dependency and build folders (`node_modules`, `dist`, `build`, `target` and the like); a file named or written like a secret (a key file, `.env`, a token in its text); a file that is not text; a file over 2 MiB, a size chosen because a ledger or note is far smaller and a larger text file is nearly always a dump. The preview says how many of each were left out.

## Where it may go

The profile must be a private GitHub repository. A public one, one GitHub cannot name, or a folder with no origin remote receives nothing, as for secrets.
