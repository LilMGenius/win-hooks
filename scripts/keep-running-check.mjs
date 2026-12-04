#!/usr/bin/env node
// Checks the profile's keepRunning list on this machine (docs/CONTRACT.md, Programs kept running):
// every entry agenv registers is the hidden agenv-<id> logon task its start command makes, every
// entry with a health command answers, and no task the list registered outlives its entry.
// One line per entry; exits 1 when any fails. An entry agenv registers only on Windows is a SKIP
// line elsewhere, since agenv keeps no program running there. verify.ps1 -Mode Live runs it.
// Usage: node scripts/keep-running-check.mjs --data-root <checkout>
import { readFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { checkKeepRunning } from '../src/lists.mjs';

const { values } = parseArgs({ options: { 'data-root': { type: 'string' } } });
const root = values['data-root'] ?? process.env.AGENV_DATA_ROOT;
if (!root) { console.error('keep-running-check: name the profile with --data-root <checkout> or AGENV_DATA_ROOT'); process.exit(2); }
const profile = JSON.parse(readFileSync(path.join(root, 'manifest.json'), 'utf8').replace(/^﻿/, ''));
if (!Array.isArray(profile.keepRunning)) { console.log('PASS keepRunning: the profile keeps no program running'); process.exit(0); }
const rows = await checkKeepRunning({ profile, ctx: { platform: process.platform, home: os.homedir(), env: process.env } });
let failed = 0;
for (const r of rows) {
  if (r.unsupported) { console.log('SKIP ' + r.id + ': ' + r.why); continue; }
  if (!r.ok) failed++;
  console.log((r.ok ? 'PASS ' : 'FAIL ') + r.id + (r.ok ? '' : ': ' + r.why));
}
if (!rows.length) console.log('PASS keepRunning: the list is empty and no task it registered is left');
process.exit(failed ? 1 : 0);
