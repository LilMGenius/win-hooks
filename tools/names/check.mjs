#!/usr/bin/env node
// Fails a tracked file that still uses a name docs/NAMES.md retired. The checker is LilMSkills:renamechk, kept beside this
// file as a byte copy because a CI runner cannot reach the skill; where the installed skill exists and differs from the
// copy, this fails first so the copy is refreshed at the next local run. scripts/verify.ps1 -Mode Repo runs it.
// Usage: node tools/names/check.mjs   (exit 0 clean, 1 a retired name or a stale copy, 2 a contracts file renamechk cannot read)
import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, '..', '..');
const copy = join(here, 'renamechk.mjs');
const installed = join(homedir(), '.agents', 'skills', 'renamechk', 'scripts', 'renamechk.mjs');

if (existsSync(installed) && !readFileSync(installed).equals(readFileSync(copy))) {
  console.error('names: tools/names/renamechk.mjs differs from the installed LilMSkills:renamechk; copy the newer of the two over the older');
  process.exit(1);
}
const run = spawnSync(process.execPath, [copy, join('docs', 'NAMES.md'), '--tracked'], { cwd: root, stdio: 'inherit' });
process.exit(run.status ?? 1);
