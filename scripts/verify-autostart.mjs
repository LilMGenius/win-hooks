#!/usr/bin/env node
import { parseArgs } from 'node:util';
import { profileAutostart } from '../src/autostart.mjs';
import { machine, profileRoot } from '../src/commands/context.mjs';

try {
  const { values } = parseArgs({ options: { 'data-root': { type: 'string' } } });
  const { profile } = profileRoot(values, process.env);
  const checks = await profileAutostart(profile, machine(values)).verify();
  for (const { ok, label, reason } of checks) console.log((ok ? 'PASS: ' : 'FAIL: ') + label + (reason ? ': ' + reason : ''));
  process.exitCode = checks.some((check) => !check.ok) ? 1 : 0;
} catch (e) {
  console.error('FAIL: ' + e.message);
  process.exitCode = 1;
}
