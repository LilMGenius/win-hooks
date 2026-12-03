#!/usr/bin/env node
// Renders support.json as docs/SUPPORT-MATRIX.md, the README's counts per category
// and the roadmap's coverage counts, and checks that
// every captures entry names something the product manifest really declares (a
// profile layout file, directory or key, or a product key such as a task), so the
// table cannot claim support the scripts do not give.
import { readFileSync, writeFileSync, realpathSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const START = '<!-- support-table:start -->';
const END = '<!-- support-table:end -->';
const PROGRESS_START = '<!-- support-progress:start -->';
const PROGRESS_END = '<!-- support-progress:end -->';
const SUMMARY_START = '<!-- support-summary:start -->';
const SUMMARY_END = '<!-- support-summary:end -->';
const LABEL = { full: '✅ Full', partial: '🟡 Partial', detect: '👀 Detected', planned: '🗓️ Planned' };

function lookup(obj, dotted) {
  return dotted.split('.').reduce((o, k) => (o && Object.hasOwn(o, k) ? o[k] : undefined), obj);
}

export function problems(registry, product) {
  const out = [];
  const layout = product.profileLayout ?? {};
  const files = new Set((layout.files ?? []).map((f) => f.repo));
  const dirs = new Set((layout.dirs ?? []).map((d) => d.repo));
  const keys = new Set(layout.keys ?? []);
  const seen = new Set();
  // Rows of one category sit together and categories follow the declared order, so
  // the README summary, the matrix and the JSON read in one sequence.
  let lastCategory = -1;
  const closed = new Set();
  for (const p of registry.programs) {
    if (seen.has(p.name)) out.push(p.name + ': listed twice');
    seen.add(p.name);
    const at = registry.categories.indexOf(p.category);
    if (at !== lastCategory) {
      if (closed.has(p.category) || at < lastCategory) out.push(p.name + ': ' + p.category + ' rows are split or out of the categories order');
      if (lastCategory >= 0) closed.add(registry.categories[lastCategory]);
      lastCategory = at;
    }
    if (!registry.levels.includes(p.level)) out.push(p.name + ': unknown level ' + p.level);
    if (!registry.categories.includes(p.category)) out.push(p.name + ': unknown category ' + p.category);
    const saved = p.level === 'full' || p.level === 'partial';
    if (saved && p.captures.length === 0) out.push(p.name + ': ' + p.level + ' names nothing it captures');
    if (!saved && p.captures.length > 0) out.push(p.name + ': ' + p.level + ' cannot capture anything');
    for (const ref of p.captures) {
      const [kind, value] = [ref.slice(0, ref.indexOf(':')), ref.slice(ref.indexOf(':') + 1)];
      const ok = kind === 'files' ? files.has(value)
        : kind === 'dirs' ? dirs.has(value)
        : kind === 'list' || kind === 'key' ? keys.has(value) || lookup(product, value) !== undefined
        : false;
      if (!ok) out.push(p.name + ': ' + ref + ' is not in manifest.json');
    }
  }
  return out;
}

// One section per category, so a reader finds a program by kind; rows keep the
// registry's order (most widely known first) and the icon carries the level.
export function table(registry) {
  const cell = (s) => s.replaceAll('|', '\\|');
  const sections = registry.categories.map((category) => {
    const rows = registry.programs.filter((p) => p.category === category);
    if (!rows.length) return null;
    return ['### ' + category, '', '| Program | Support | What is saved |', '| --- | --- | --- |',
      ...rows.map((p) => '| ' + [p.name, LABEL[p.level], p.what].map(cell).join(' | ') + ' |')].join('\n');
  }).filter(Boolean);
  return sections.join('\n\n');
}

// Counts per level, and the share of installed programs (every level but planned) that is saved in full.
export function progress(registry) {
  const count = (l) => registry.programs.filter((p) => p.level === l).length;
  const installed = registry.programs.length - count('planned');
  const share = installed ? Math.round((count('full') / installed) * 100) : 0;
  return ['| ' + registry.levels.map((l) => LABEL[l]).join(' | ') + ' | Full among installed |',
    '| ' + registry.levels.map(() => '---').join(' | ') + ' | --- |',
    '| ' + registry.levels.map(count).join(' | ') + ' | ' + count('full') + ' of ' + installed + ' (' + share + '%) |'].join('\n');
}

// One row per category with its count at each level (blank for none), each category linked to its section of the matrix.
export function summary(registry) {
  const anchor = (category) => category.toLowerCase().replace(/[^a-z0-9 -]/g, '').replaceAll(' ', '-');
  const rows = registry.categories.map((category) => {
    const counts = registry.levels.map((l) => registry.programs.filter((p) => p.category === category && p.level === l).length);
    return '| [' + category + '](docs/SUPPORT-MATRIX.md#' + anchor(category) + ') | ' + counts.map((n) => (n ? String(n) : '')).join(' | ') + ' |';
  });
  return ['| Category | ' + registry.levels.map((l) => LABEL[l]).join(' | ') + ' |', '| --- | ' + registry.levels.map(() => '---:').join(' | ') + ' |', ...rows].join('\n');
}

function fill(text, start, end, body, name) {
  const a = text.indexOf(start);
  const b = text.indexOf(end);
  if (a < 0 || b < a) throw new Error(name + ' has no ' + start + ' ... ' + end + ' block');
  return text.slice(0, a + start.length) + '\n\n' + body + '\n\n' + text.slice(b);
}

export const render = (doc, registry) => fill(doc, START, END, table(registry), 'docs/SUPPORT-MATRIX.md');
export const renderProgress = (roadmap, registry) => fill(roadmap, PROGRESS_START, PROGRESS_END, progress(registry), 'docs/ROADMAP.md');
export const renderSummary = (readme, registry) => fill(readme, SUMMARY_START, SUMMARY_END, summary(registry), 'README.md');

if (realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))) {
  const registry = JSON.parse(readFileSync(join(root, 'support.json'), 'utf8'));
  const product = JSON.parse(readFileSync(join(root, 'manifest.json'), 'utf8'));
  const found = problems(registry, product);
  for (const [rel, draw] of [['docs/SUPPORT-MATRIX.md', render], ['docs/ROADMAP.md', renderProgress], ['README.md', renderSummary]]) {
    const path = join(root, rel);
    const current = readFileSync(path, 'utf8');
    const next = draw(current, registry);
    if (next === current) continue;
    if (process.argv.includes('--write')) writeFileSync(path, next);
    else found.push(rel + ' is stale; run node scripts/support-table.mjs --write');
  }
  for (const f of found) console.log(f);
  process.exit(found.length ? 1 : 0);
}
