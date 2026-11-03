#!/usr/bin/env node
// Renders support.json as docs/SUPPORT-MATRIX.md, the README summary and the
// roadmap's coverage counts, and checks that
// every captures entry names something manifest.json really declares, so the
// table cannot claim support the scripts do not give.
import { readFileSync, writeFileSync, realpathSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const START = '<!-- support-table:start -->';
const END = '<!-- support-table:end -->';
const PROGRESS_START = '<!-- support-progress:start -->';
const PROGRESS_END = '<!-- support-progress:end -->';
const LABEL = { full: '✅ Full', partial: '🟡 Partial', detect: '👀 Detected', planned: '🗓️ Planned' };

function lookup(obj, dotted) {
  return dotted.split('.').reduce((o, k) => (o && Object.hasOwn(o, k) ? o[k] : undefined), obj);
}

export function problems(registry, manifest) {
  const out = [];
  const files = new Set((manifest.files ?? []).map((f) => f.repo));
  const dirs = new Set((manifest.dirs ?? []).map((d) => d.repo));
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
        : kind === 'list' ? Array.isArray(lookup(manifest, value))
        : kind === 'key' ? lookup(manifest, value) !== undefined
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

function fill(text, start, end, body, name) {
  const a = text.indexOf(start);
  const b = text.indexOf(end);
  if (a < 0 || b < a) throw new Error(name + ' has no ' + start + ' ... ' + end + ' block');
  return text.slice(0, a + start.length) + '\n\n' + body + '\n\n' + text.slice(b);
}

// One row per category for the README: how many programs at each level, linked to the full matrix.
export function summary(registry) {
  const rows = registry.categories.map((c) => {
    const ps = registry.programs.filter((p) => p.category === c);
    if (!ps.length) return null;
    const anchor = c.toLowerCase().replace(/[^a-z0-9 -]/g, '').replace(/ /g, '-');
    return '| [' + c + '](./docs/SUPPORT-MATRIX.md#' + anchor + ') | ' + registry.levels.map((l) => ps.filter((p) => p.level === l).length || '').join(' | ') + ' |';
  }).filter(Boolean);
  return ['| Category | ' + registry.levels.map((l) => LABEL[l]).join(' | ') + ' |', '| --- | ' + registry.levels.map(() => '---:').join(' | ') + ' |', ...rows].join('\n');
}

export const render = (doc, registry) => fill(doc, START, END, table(registry), 'docs/SUPPORT-MATRIX.md');
export const renderSummary = (readme, registry) => fill(readme, START, END, summary(registry), 'README.md');
export const renderProgress = (roadmap, registry) => fill(roadmap, PROGRESS_START, PROGRESS_END, progress(registry), 'docs/ROADMAP.md');

if (realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))) {
  const registry = JSON.parse(readFileSync(join(root, 'support.json'), 'utf8'));
  const manifest = JSON.parse(readFileSync(join(root, 'manifest.json'), 'utf8'));
  const found = problems(registry, manifest);
  for (const [rel, draw] of [['docs/SUPPORT-MATRIX.md', render], ['README.md', renderSummary], ['docs/ROADMAP.md', renderProgress]]) {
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
