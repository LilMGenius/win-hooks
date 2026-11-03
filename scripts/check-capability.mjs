#!/usr/bin/env node
// The capability check untrusted pull requests run (.github/workflows/capability.yml): the catalog
// passes every check against the adapters and support cells as committed, and every support cell
// names a known adapter, OS, architecture, operation and status, with verified cells naming tier G
// evidence. It reads files as data; adapter modules are loaded only to list their declarations.
import { builtinRegistry, loadSupport, SUPPORT_STATUSES } from '../src/inventory.mjs';
import { checkCatalog } from '../src/profiles/catalog.mjs';

const registry = await builtinRegistry();
const support = loadSupport();
const problems = checkCatalog({ registry, support }).map((p) => 'catalog ' + p.entry + ': ' + p.code + ' ' + p.detail);
for (const c of support.cells) {
  const at = [c.adapter, c.os, c.arch, c.operation].join(' ');
  if (c.adapter !== '*' && !registry.get(c.adapter)) problems.push('cell ' + at + ': no registered adapter');
  if (c.os !== '*' && !support.os.includes(c.os)) problems.push('cell ' + at + ': unknown os');
  if (c.arch !== '*' && !support.arch.includes(c.arch)) problems.push('cell ' + at + ': unknown arch');
  if (!support.operations.includes(c.operation)) problems.push('cell ' + at + ': unknown operation');
  if (!SUPPORT_STATUSES.includes(c.status)) problems.push('cell ' + at + ': unknown status ' + c.status);
  if (c.status === 'verified' && !/tier G|\/live/.test(String(c.evidence))) problems.push('cell ' + at + ': verified without tier G evidence');
}
for (const p of problems) console.error(p);
console.log(problems.length ? problems.length + ' capability problem(s)' : 'capability ok: catalog and ' + support.cells.length + ' support cells');
process.exit(problems.length ? 1 : 0);
