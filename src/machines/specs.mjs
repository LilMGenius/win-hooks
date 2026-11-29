// What a machine says about itself, and the register row that says it in words. The PowerShell that reads it is specs/read.ps1, run
// on the machine over the same ssh hop as a run; this file parses the answer and builds the row. A row never holds a serial number,
// a user name or an address of the machine's network: the reading does not ask for them.
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { run } from '../runtime.mjs';

export const SPECS_MARKER = '@@agenv-specs ';
const SCRIPT = path.join(path.dirname(fileURLToPath(import.meta.url)), 'specs', 'read.ps1');

export function parseSpecs(text) {
  const line = String(text).split(/\r?\n/).find((l) => l.startsWith(SPECS_MARKER));
  let specs;
  try { specs = JSON.parse(line.slice(SPECS_MARKER.length)); } catch { throw new Error('The machine did not answer with its specification (no readable "' + SPECS_MARKER.trim() + '" line came back).'); }
  if (!(specs?.ramGB > 0)) throw new Error("The machine's answer has no memory size (ramGB), so it is not a specification.");
  return specs;
}

// The script without its comment lines, so what travels on a command line is as short as it can be.
export const specsScript = () => readFileSync(SCRIPT, 'utf8').split(/\r?\n/).filter((l) => !/^\s*#/.test(l)).join('\n');

// command is { executable, args } that runs specsScript() in PowerShell, on this machine or over ssh (transport.powershellCommand).
export async function readSpecs(command, { timeoutMs = 90_000 } = {}) {
  const r = await run({ ...command, timeoutMs });
  if (r.exit !== 0 || r.error) {
    const why = (r.stderr.text.trim().split(/\r?\n/)[0] || r.error || 'exit ' + r.exit).slice(0, 200);
    throw new Error('The machine could not be asked for its specification (' + why + ').');
  }
  return parseSpecs(r.stdout.text);
}

const join = (items, one) => items.map(one).filter(Boolean).join('; ');

function memoryWords(modules) {
  if (!modules?.length) return undefined;
  const same = modules.every((m) => m.gb === modules[0].gb && m.mhz === modules[0].mhz);
  const speed = (m) => (m.mhz ? ' at ' + m.mhz + ' MHz' : '');
  return same ? modules.length + ' x ' + modules[0].gb + ' GB' + speed(modules[0]) : modules.map((m) => m.gb + ' GB' + speed(m)).join(' + ');
}

// The register row a reading gives. Keys with nothing to say are left out, and only the keys a caller names beyond the reading
// (id, host, place, role, reach, state) are added, so merging a row into a hand-kept one changes just what was asked.
export function registerRow(specs, { id, host, place, role, reach, state, now = new Date() }) {
  const row = {
    id,
    model: [specs.maker, specs.model].filter(Boolean).join(' '),
    os: [specs.os?.caption, specs.os?.version].filter(Boolean).join(' '),
    memoryGB: specs.ramGB,
    cpu: specs.cpu?.name && specs.cpu.name + (specs.cpu.cores ? ', ' + specs.cpu.cores + ' cores, ' + specs.cpu.threads + ' threads' : ''),
    memory: memoryWords(specs.memoryModules),
    gpu: join(specs.gpus ?? [], (g) => g.name),
    storage: join(specs.disks ?? [], (d) => d.model + ' ' + d.gb + ' GB'),
    display: specs.display,
    network: join(specs.adapters ?? [], (a) => a.name + (a.speed ? ' ' + a.speed : '')),
    host, place, role, reach, state,
    source: 'agenv machine specs, read ' + now.toISOString().slice(0, 10),
  };
  return Object.fromEntries(Object.entries(row).filter(([, v]) => v !== undefined && v !== ''));
}

// A short reading in words for the terminal.
export function specsWords(specs) {
  const lines = [[specs.maker, specs.model].filter(Boolean).join(' ') + ' (' + [specs.os?.caption, specs.os?.version].filter(Boolean).join(' ') + '): ' + specs.ramGB + ' GB memory, ' + specs.cpu?.name + '.'];
  if (specs.gpus?.length) lines.push('Graphics: ' + join(specs.gpus, (g) => g.name) + '.');
  if (specs.disks?.length) lines.push('Storage: ' + join(specs.disks, (d) => d.model + ' ' + d.gb + ' GB') + '; free ' + join(specs.volumes ?? [], (v) => v.drive + ' ' + v.freeGB + ' of ' + v.totalGB + ' GB') + '.');
  if (specs.adapters?.length) lines.push('Network: ' + join(specs.adapters, (a) => a.name + ' ' + a.speed) + '.');
  return lines;
}
