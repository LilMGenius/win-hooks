#!/usr/bin/env node
// Keeps one person's or one household's values out of the tracked files, since the product is installed by strangers on machines
// that are not the author's. Two layers:
//   shapes   a private-network address, and a path into a local evidence folder, found in any tracked text file by what they look
//            like. Older findings sit in scripts/openness-baseline.json as counts per file; a count may only fall.
//   needles  exact values (names, handles, host names, addresses) from a JSON file the owner makes from their own records, given with
//            --needles <file> or AGENV_DEID_NEEDLES. Rows are { label, value, ci?, regex? } like the paperthin:deid skill reads. A hit
//            is reported by file, line and label, never the value, and the file never lives in a repository.
//   node scripts/openness-check.mjs [--needles <file>] [--write-baseline]
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.dirname(HERE);
const BASELINE = path.join(HERE, 'openness-baseline.json');
// Files that are generated, binary or not prose a person wrote.
const SKIP = /^(ui\/dist\/|package-lock\.json$|scripts\/openness-baseline\.json$)|\.(png|jpe?g|gif|ico|webp|woff2?|zip|exe|node)$/i;

// RFC 1918 ranges, not the documentation ranges (192.0.2.x, 198.51.100.x, 203.0.113.x) a stranger's example may use.
const PRIVATE = /(?<![\d.])(?:10\.\d{1,3}\.\d{1,3}\.\d{1,3}|192\.168\.\d{1,3}\.\d{1,3}|172\.(?:1[6-9]|2\d|3[01])\.\d{1,3}\.\d{1,3})(?![\d.])/g;
// A path into the maintainers' local evidence folder, a dead reference for everyone else. A tool's own config folder of the same prefix is not one.
const EVIDENCE = /\.omo[\\/]evidence/g;
const RULES = [['private-address', PRIVATE], ['evidence-path', EVIDENCE]];

export function findingsIn(text) {
  const out = [];
  text.split(/\r?\n/).forEach((line, i) => {
    for (const [rule, re] of RULES) for (const _ of line.matchAll(re)) out.push({ rule, line: i + 1 });
  });
  return out;
}

export function countsOf(files) {
  const counts = {};
  for (const f of files) {
    for (const x of findingsIn(f.text)) {
      counts[f.path] ??= {};
      counts[f.path][x.rule] = (counts[f.path][x.rule] ?? 0) + 1;
    }
  }
  return counts;
}

// fail: a count above its baseline (a new file's baseline is 0). lower: a baseline above what is found, to be lowered.
export function compare(found, baseline) {
  const fail = [];
  const lower = [];
  for (const [file, rules] of Object.entries(found)) for (const [rule, n] of Object.entries(rules)) {
    const allowed = baseline[file]?.[rule] ?? 0;
    if (n > allowed) fail.push(file + ' ' + rule + ' ' + n + ' > baseline ' + allowed);
  }
  for (const [file, rules] of Object.entries(baseline)) for (const [rule, n] of Object.entries(rules)) {
    const now = found[file]?.[rule] ?? 0;
    if (now < n) lower.push(file + ' ' + rule + ' ' + n + ' -> ' + now);
  }
  return { fail, lower };
}

export function needleProblems(files, needles) {
  const compiled = needles.map((n) => {
    if (typeof n.value !== 'string' || n.value.length < 3) throw new Error('needle ' + n.label + ' is shorter than three characters; use a pattern with word boundaries');
    return { label: n.label, re: new RegExp(n.regex ? n.value : n.value.replace(/[.*+?^$()|[\]\\{}]/g, '\\$&'), n.ci ? 'i' : '') };
  });
  const out = [];
  for (const f of files) f.text.split(/\r?\n/).forEach((line, i) => { for (const n of compiled) if (n.re.test(line)) out.push(f.path + ':' + (i + 1) + ' ' + n.label); });
  return out;
}

function trackedFiles() {
  const names = execFileSync('git', ['-C', ROOT, 'ls-files', '-z'], { encoding: 'utf8', maxBuffer: 64 << 20 }).split('\0').filter(Boolean);
  const files = [];
  for (const name of names) {
    if (SKIP.test(name)) continue;
    const file = path.join(ROOT, name);
    if (!existsSync(file)) continue;
    const buffer = readFileSync(file);
    if (buffer.includes(0)) continue;
    files.push({ path: name, text: buffer.toString('utf8') });
  }
  return files;
}

function main(argv) {
  const needleArg = argv.indexOf('--needles') >= 0 ? argv[argv.indexOf('--needles') + 1] : process.env.AGENV_DEID_NEEDLES;
  const files = trackedFiles();
  const found = countsOf(files);
  if (argv.includes('--write-baseline')) {
    writeFileSync(BASELINE, JSON.stringify(found, null, 1) + '\n');
    console.log('baseline written: ' + Object.keys(found).length + ' files');
    return 0;
  }
  const baseline = existsSync(BASELINE) ? JSON.parse(readFileSync(BASELINE, 'utf8')) : {};
  const { fail, lower } = compare(found, baseline);
  for (const l of fail) console.log(l);
  for (const l of lower) console.log('baseline can be lowered: ' + l + ' (node scripts/openness-check.mjs --write-baseline)');
  let bad = fail.length;
  if (needleArg) {
    const problems = needleProblems(files, JSON.parse(readFileSync(needleArg, 'utf8')));
    for (const p of problems) console.log(p);
    bad += problems.length;
  } else {
    console.log('no needle file given (--needles or AGENV_DEID_NEEDLES): only the shapes were checked');
  }
  console.log(bad ? 'openness check failed: ' + bad + ' finding' + (bad === 1 ? '' : 's') + '. A new value of one person or machine belongs in an argument, a setting or the person\'s own register, not in a tracked file.' : 'openness check passed');
  return bad ? 1 : 0;
}

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) process.exitCode = main(process.argv.slice(2));
