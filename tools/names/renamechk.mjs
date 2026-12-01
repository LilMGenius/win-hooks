#!/usr/bin/env node
// Fails a document or source file that still uses a name its contracts file retired. Writers who work in parallel
// share one contracts file; every backticked token under its "Retired names" heading is a name it replaced (so that
// section mentions anything else, its checker included, without backticks), and this check names each line that
// still uses one. A <placeholder> inside a name matches one path segment. "Kept phrases" lists text that contains a
// retired name and stays (another product's name, a quoted title); "Kept paths" lists globs whose files keep old
// names (records, migrations, release notes) when a directory is searched.
// Usage: node renamechk.mjs <contracts.md> <file-or-dir>...        .md files under a directory, any file named
//        node renamechk.mjs <contracts.md> --tracked [<dir>...]    every text file git tracks under each dir (default .)
// exit 0 clean, 1 hits, 2 usage
import { execFileSync } from 'node:child_process';
import { readdirSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { join, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

// The backticked tokens under the first heading with this title, up to the next heading of its level or above.
export function section(contracts, title) {
  const lines = String(contracts).split(/\r?\n/);
  const start = lines.findIndex((l) => l.match(/^#{1,6}\s+(.+?)\s*$/)?.[1].toLowerCase() === title.toLowerCase());
  if (start < 0) return null;
  const level = lines[start].match(/^#+/)[0].length;
  const tokens = [];
  for (const line of lines.slice(start + 1)) {
    const h = line.match(/^(#{1,6})\s/);
    if (h && h[1].length <= level) break;
    for (const m of line.matchAll(/\x60([^\x60]+)\x60/g)) tokens.push(m[1]);
  }
  return tokens;
}

export const retiredNames = (contracts) => section(contracts, 'Retired names');

const escape = (s) => s.replace(/[.*+?^$\{\}()|[\]\\]/g, '\\$&');
const SEGMENT = '[^/\\s\x60]';
const EDGE = /^<[^>]+>|<[^>]+>$/g;

// One pattern per name: literal text, a <placeholder> as one path segment, and word edges kept so a retired identifier
// does not match inside a longer one. A placeholder at either end only has to touch one segment character, so it is a
// lookaround there; matched whole, it backtracks over every start of a long line such as minified JSON.
export function namePattern(name) {
  const core = name.replace(EDGE, '');
  const body = escape(core).replace(/<[^>]+>/g, SEGMENT + '+');
  const before = /^<[^>]+>/.test(name) ? '(?<=' + SEGMENT + ')' : /^\w/.test(core) ? '(?<![\\w$])' : '';
  const after = /<[^>]+>$/.test(name) ? '(?=' + SEGMENT + ')' : /\w$/.test(core) ? '(?![\\w$])' : '';
  return new RegExp(before + body + after);
}

// [{line, name}] for every line of text that uses a retired name, in line order. A kept phrase is blanked first, so a
// retired name inside it passes while the same name elsewhere on the line still fails.
export function findRetired(text, names, kept = []) {
  const patterns = names.map((n) => [n, namePattern(n)]);
  const hits = [];
  String(text).split(/\r?\n/).forEach((l, i) => {
    const line = kept.reduce((s, phrase) => s.replaceAll(phrase, ' '), l);
    for (const [name, re] of patterns) if (re.test(line)) hits.push({ line: i + 1, name });
  });
  return hits;
}

// A glob over forward-slash paths: ** crosses folders, * and ? stay inside one.
export function globPattern(glob) {
  const parts = { '**/': '(?:.*/)?', '**': '.*', '*': '[^/]*', '?': '[^/]' };
  return new RegExp('^' + glob.split(/(\*\*\/|\*\*|\*|\?)/).map((p) => parts[p] ?? escape(p)).join('') + '$');
}

function markdownFiles(path) {
  if (!statSync(path).isDirectory()) return [path];
  return readdirSync(path).flatMap((n) => (n.startsWith('.') ? [] : markdownFiles(join(path, n)).filter((f) => statSync(f).isDirectory() || /\.md$/i.test(f))));
}

// Every file git tracks under dir, shown as its path from the repository root.
function trackedFiles(dir) {
  const root = execFileSync('git', ['-C', dir, 'rev-parse', '--show-toplevel'], { encoding: 'utf8' }).trim();
  const listed = execFileSync('git', ['-C', dir, 'ls-files', '-z', '--full-name', '.'], { encoding: 'utf8', maxBuffer: 1 << 28 });
  return listed.split('\0').filter(Boolean).map((rel) => ({ shown: rel, path: join(root, rel) }));
}

// The text of a file, or null for a binary (a NUL in its first 8000 bytes) or a path listed but missing from disk.
function textOf(path) {
  let bytes;
  try { bytes = readFileSync(path); } catch { return null; }
  return bytes.subarray(0, 8000).includes(0) ? null : bytes.toString('utf8');
}

// Compared as real paths, so a call through the skill's junction still runs.
if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [contracts, ...rest] = process.argv.slice(2);
  const tracked = rest.includes('--tracked');
  const targets = rest.filter((a) => a !== '--tracked');
  if (!contracts || (!tracked && !targets.length)) {
    console.error('usage: node renamechk.mjs <contracts.md> <file-or-dir>... | --tracked [<dir>...]');
    process.exit(2);
  }
  const contractText = readFileSync(contracts, 'utf8');
  const names = retiredNames(contractText);
  if (!names?.length) {
    console.error('renamechk: ' + contracts + ' has no "Retired names" heading with backticked names');
    process.exit(2);
  }
  const kept = section(contractText, 'Kept phrases') ?? [];
  const keptPaths = (section(contractText, 'Kept paths') ?? []).map(globPattern);
  const isKept = (shown) => keptPaths.some((re) => re.test(shown.split(sep).join('/').replace(/^\.\//, '')));
  // A file named on the command line is always read; a file found by searching a directory skips the kept paths.
  const files = tracked
    ? (targets.length ? targets : ['.']).flatMap(trackedFiles).filter((f) => !isKept(f.shown))
    : targets.flatMap((t) => markdownFiles(t).map((f) => ({ shown: f, path: f, named: f === t }))).filter((f) => f.named || !isKept(f.shown));
  // Paths are compared as the file system resolves them: git names the repository by its long path, while the current
  // folder may carry a Windows 8.3 short name (RUNNER~1 on a GitHub runner), and the contracts file must still be skipped.
  const real = (path) => { try { return realpathSync.native(path); } catch { return resolve(path); } };
  const self = real(contracts);
  let count = 0;
  let checked = 0;
  for (const f of files.filter((f) => real(f.path) !== self)) {
    const text = textOf(f.path);
    if (text === null) continue;
    checked += 1;
    for (const h of findRetired(text, names, kept)) {
      count += 1;
      console.log(f.shown + ':' + h.line + ': retired name ' + h.name);
    }
  }
  console.log('renamechk: ' + names.length + ' names, ' + checked + ' files, ' + (count ? count + ' hit(s)' : 'clean'));
  process.exit(count ? 1 : 0);
}
