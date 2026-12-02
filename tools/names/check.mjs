#!/usr/bin/env node
// Fails tracked text and paths that use a name docs/NAMES.md retired. The checker is LilMSkills:renamechk, kept beside this
// file as a byte copy because a CI runner cannot reach the skill; where the installed skill exists and differs from the
// copy, this fails first so the copy is refreshed at the next local run. scripts/verify.ps1 -Mode Repo runs it.
// Usage: node tools/names/check.mjs   (exit 0 clean, 1 a retired name or a stale copy, 2 a contracts file renamechk cannot read)
import { execFileSync, spawnSync } from 'node:child_process';
import { namePattern, retiredNames } from './renamechk.mjs';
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
const contract = join(root, 'docs', 'NAMES.md');
const run = spawnSync(process.execPath, [copy, contract, '--tracked'], { cwd: root, stdio: 'inherit' });
if (run.status !== 0 && run.status !== 1) process.exit(run.status ?? 1);

// Git emits slash-separated paths on every platform. NUL delimiters preserve spaces and newlines.
const paths = execFileSync('git', ['ls-files', '-z'], { cwd: root, encoding: 'utf8' }).split('\0').filter(Boolean);
const names = retiredNames(readFileSync(contract, 'utf8')).map(name => [name, namePattern(name)]);
let hits = 0;
for (const path of paths) {
  for (const [name, pattern] of names) {
    if (!pattern.test('/' + path)) continue;
    console.log(path + ': retired name ' + name + ' in the path');
    hits++;
  }
}
console.log(`names: ${paths.length} tracked paths, ${hits ? hits + ' hit(s)' : 'clean'}`);
process.exitCode = hits ? 1 : run.status;
