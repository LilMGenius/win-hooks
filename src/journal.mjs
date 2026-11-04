// The journal of what agenv did on this machine, kept under an explicit state root.
// Two streams with different lifetimes: operations.jsonl holds the intent written before every
// owned write and the receipt written after it, which resume and rollback depend on, so it is
// never rotated or pruned; diagnostics.jsonl holds progress and failure events, rotated so the
// diagnostic files together stay under a byte cap (50 MiB by default). Every entry is redacted
// before it reaches disk and each append is flushed, so a crash leaves at most a torn last line,
// which the reader skips.
import { appendFileSync, closeSync, existsSync, fsyncSync, mkdirSync, openSync, readFileSync, readdirSync, renameSync, rmSync, statSync, writeSync } from 'node:fs';
import path from 'node:path';
import { redact } from './redact.mjs';

export const DEFAULT_DIAGNOSTIC_CAP = 50 * 1024 * 1024;

function appendDurable(file, line) {
  const fd = openSync(file, 'a');
  try { writeSync(fd, line); fsyncSync(fd); } finally { closeSync(fd); }
}

// Only the last line can be torn by a crash, since every append is flushed before the next; a
// line that does not parse anywhere before it is corruption, reported with the file and line.
function readLines(file) {
  if (!existsSync(file)) return [];
  const lines = readFileSync(file, 'utf8').split('\n');
  const last = lines.findLastIndex((l) => l.trim());
  const out = [];
  lines.forEach((line, i) => {
    if (!line.trim()) return;
    try { out.push(JSON.parse(line)); }
    catch (e) { if (i !== last) throw Object.assign(new Error(file + ' line ' + (i + 1) + ' is not a journal entry: ' + e.message), { code: 'journal-corrupt' }); }
  });
  return out;
}

export function openJournal({ stateRoot, home, diagnosticCap = DEFAULT_DIAGNOSTIC_CAP, now = () => new Date().toISOString() }) {
  const dir = path.join(stateRoot, 'journal');
  mkdirSync(dir, { recursive: true });
  // Paths are stored as {HOME} and read back as this machine's home.
  const expand = (v) => (typeof v === 'string' && home ? v.split('{HOME}').join(home) : Array.isArray(v) ? v.map(expand) : v && typeof v === 'object' ? Object.fromEntries(Object.entries(v).map(([k, x]) => [k, expand(x)])) : v);
  const operations = path.join(dir, 'operations.jsonl');
  const diagnostics = path.join(dir, 'diagnostics.jsonl');
  const rotated = () => readdirSync(dir).filter((f) => /^diagnostics\.\d+\.jsonl$/.test(f)).sort((a, b) => Number(a.split('.')[1]) - Number(b.split('.')[1]));
  const rotate = (incoming) => {
    const size = (f) => (existsSync(path.join(dir, f)) ? statSync(path.join(dir, f)).size : 0);
    const half = Math.floor(diagnosticCap / 2);
    if (size('diagnostics.jsonl') + incoming > half) {
      const n = rotated().length ? Number(rotated().at(-1).split('.')[1]) + 1 : 1;
      if (existsSync(diagnostics)) renameSync(diagnostics, path.join(dir, 'diagnostics.' + n + '.jsonl'));
    }
    let files = rotated();
    let total = files.reduce((s, f) => s + size(f), 0) + size('diagnostics.jsonl') + incoming;
    while (total > diagnosticCap && files.length) { total -= size(files[0]); rmSync(path.join(dir, files[0])); files = files.slice(1); }
  };
  return Object.freeze({
    dir,
    operation(entry) {
      appendDurable(operations, JSON.stringify(redact({ at: now(), ...entry }, home)) + '\n');
    },
    diagnostic(entry) {
      const line = JSON.stringify(redact({ at: now(), ...entry }, home)) + '\n';
      rotate(Buffer.byteLength(line));
      appendFileSync(diagnostics, line);
    },
    operations: () => readLines(operations).map(expand),
    diagnostics: () => [...rotated().map((f) => path.join(dir, f)), diagnostics].flatMap(readLines),
    diagnosticBytes: () => [...rotated(), 'diagnostics.jsonl'].reduce((s, f) => s + (existsSync(path.join(dir, f)) ? statSync(path.join(dir, f)).size : 0), 0),
  });
}
