import { readFileSync } from 'node:fs';

// The body of one release, written from the facts of its commits and nothing else. Two surfaces draw from this one function so a page and a Release
// cannot disagree, and they differ in what they keep, not in how they write:
//   release: the GitHub Release, read by the team that works in the repository. English. Every change of the range, internal ones too, in named groups.
//   docs:    the Docs Changelog, read by a Maker. English and Korean. Only what a Maker can meet; a version with nothing visible says so in one line.
// A line is the commit's own sentence (its subject states the problem the commit solved) with the bullets of its message beneath it, which state what it
// changed, so "what was wrong, what is true now" reads from one entry. A commit with no bullets is its subject alone. A body with no line cannot be built.

// The repository's own table, tools/release/areas.json: { areas: [{ id, en, ko, scopes }], names: { scope: name }, inside: [scope] }. A scope in "inside" is
// what a Maker never meets (CI, tests, release tooling); every other scope of a feat, fix or perf commit is a change a Maker can meet.
const TABLE = (() => { try { return JSON.parse(readFileSync(new URL('./areas.json', import.meta.url), 'utf8')); } catch { return { areas: [], names: {}, inside: [] }; } })();
export const AREAS = TABLE.areas;
export const SCOPE_NAMES = TABLE.names;
const INSIDE = new Set(TABLE.inside ?? []);
// Who the open groups are for: the repository's own word for its reader (areas.json "reader"), Makers for COGGS, another for a repository that serves others.
const READER = TABLE.reader ?? 'Makers';
export const areaOf = (scope) => AREAS.find((a) => a.scopes.includes(scope)) ?? AREAS.find((a) => a.id === 'platform') ?? { id: 'other', en: 'Other', ko: '그 밖', scopes: [] };
const nameOf = (scope) => SCOPE_NAMES[scope] ?? (scope ? scope[0].toUpperCase() + scope.slice(1) : 'Other');
export const ROOT_VERSION = '0.1.0';
const VISIBLE_TYPES = new Set(['feat', 'fix', 'perf']);
export const isVisible = (c) => c.breaking || (VISIBLE_TYPES.has(c.type) && !INSIDE.has(c.scope));

const TEXT = {
  en: {
    // A subject states the problem a commit solved, so each heading says that the lines below are what was wrong or missing before the version.
    lang: 'en',
    now: 'Now: ',
    kinds: { breaking: 'breaking', feat: 'new', fix: 'fixed', perf: 'faster' },
    forMakers: 'For ' + READER + ': ',
    mostlyIn: (area) => 'mostly in ' + area,
    noneVisible: 'Nothing for ' + READER + ' changed in this version.',
    insideLine: (parts) => 'Inside: ' + parts + '.',
    groups: { breaking: 'Breaking changes', feat: 'New (what was missing before)', fix: 'Fixed (what was wrong before)', perf: 'Faster and steadier (what was slow or fragile before)', tool: 'Tooling and release process', test: 'Tests', ci: 'CI and build', docs: 'Documentation', maint: 'Maintenance', other: 'Other' },
    folded: (n) => ' (' + n + ' changes)',
    released: (d, t) => 'Released ' + d + ' ' + t + ' KST.',
    mostly: (area, n, m) => 'This version is mostly about ' + area + ' (' + n + ' of ' + m + ' changes).',
    across: (areas) => 'Changes in ' + areas.slice(0, -1).join(', ') + (areas.length > 1 ? ' and ' : '') + areas.at(-1) + '.',
    nothing: (parts) => 'Nothing for ' + READER + ' changed in this version. Inside: ' + parts + '.',
    inside: (n) => 'Inside: ' + n + ' more internal ' + (n === 1 ? 'change' : 'changes') + ' (CI, tests, tooling, documentation).',
    compare: 'Full changes',
    root: 'The first version: the restart root of this repository.',
  },
  ko: {
    lang: 'ko',
    now: '지금은: ',
    groups: { breaking: '호환되지 않는 변경', feat: '새로 생긴 것 (전에는 이랬어요)', fix: '고친 것 (전에는 이랬어요)', perf: '빨라지고 안정된 것 (전에는 이랬어요)' },
    folded: (n) => ' (' + n + '건)',
    released: (d, t) => d + ' ' + t + '(KST)에 나왔어요.',
    mostly: (area, n, m) => '이 버전은 주로 ' + area + ' 변경이에요(' + m + '건 중 ' + n + '건).',
    across: (areas) => areas.join(', ') + '에 변경이 있어요.',
    nothing: (parts) => 'Maker가 화면에서 만나는 변경은 없어요. 내부 변경: ' + parts + '.',
    inside: (n) => '내부 변경 ' + n + '건(CI, 시험, 도구, 문서)이 더 있어요.',
    compare: '전체 변경',
    root: '첫 버전이에요. 이 저장소를 다시 시작한 뿌리예요.',
  },
};
const INSIDE_NAMES = { ko: { tool: '도구와 릴리스', test: '시험', ci: 'CI와 빌드', docs: '문서', maint: '유지보수', other: '그 밖', internal: '플랫폼과 도구' }, en: { tool: 'tooling and release process', test: 'tests', ci: 'CI and build', docs: 'documentation', maint: 'maintenance', other: 'other', internal: 'platform and tooling' } };

// The inside groups whose name is a plural noun read in the singular for a count of one ("1 test"); the others are mass nouns or phrases.
const SINGULAR = { en: { test: 'test' }, ko: {} };

// The Seoul date and time of the head commit the release covers.
export function whenOf(release) {
  const d = new Date(new Date(release.at).getTime() + 9 * 3600e3).toISOString();
  return { date: d.slice(0, 10), time: d.slice(11, 16) };
}

// Lines of one group whose subjects differ in exactly one word fold into one line that lists the words, with the count: sixteen 'staged <name> for generated
// games' lines read as one. A run needs three lines, a line joins one run only, the first line of a run keeps its place. A line with bullets never folds,
// since folding would drop what its bullets say.
export function foldRuns(items, minRun = 3) {
  const words = items.map((it) => it.subject.split(' '));
  const clusters = new Map();
  items.forEach((it, i) => {
    if (it.bullets?.length) return;
    words[i].forEach((_, p) => {
      const key = it.name + '\u0000' + words[i].length + '\u0000' + p + '\u0000' + words[i].filter((__, q) => q !== p).join(' ');
      (clusters.get(key) ?? clusters.set(key, []).get(key)).push(i);
    });
  });
  const taken = new Set(), folds = new Map();
  for (const [key, idx] of [...clusters].sort((a, b) => b[1].length - a[1].length)) {
    const free = idx.filter((i) => !taken.has(i));
    if (free.length < minRun) continue;
    const p = Number(key.split('\u0000')[2]);
    const variants = [...new Set(free.map((i) => words[i][p]))];
    if (variants.length < minRun) continue;
    free.forEach((i) => taken.add(i));
    const head = free[0];
    folds.set(head, { count: free.length, subject: words[head].map((w, q) => (q === p ? variants.join(', ') : w)).join(' ') });
    free.slice(1).forEach((i) => folds.set(i, null));
  }
  return items.flatMap((it, i) => (folds.has(i) ? (folds.get(i) ? [{ ...it, subject: folds.get(i).subject, count: folds.get(i).count }] : []) : [it]));
}

const innerGroup = (c) => ({ test: 'test', ci: 'ci', build: 'ci', docs: 'docs', refactor: 'maint', style: 'maint', chore: 'maint' }[c.type] ?? 'other');
const groupOf = (c) => (c.breaking ? 'breaking' : VISIBLE_TYPES.has(c.type) ? c.type : innerGroup(c));
// A change a Maker cannot meet but that is a feat, fix or perf of the tooling (the release process, CI scripts) folds with the inside groups under its own name.
const insideKey = (c) => (VISIBLE_TYPES.has(c.type) ? 'tool' : innerGroup(c));

// A subject is written in one of two forms: the problem it solved ("the Changelog was hand-written") or the thing it did ("isolated game files on a separate host").
// The rule is the first word: a past-tense verb (ending in -ed, or one of the common irregular ones) makes it an action; anything else reads as the problem.
// Under a problem, a first bullet that is itself an action ("Pinned it to...") is introduced with "Now:", so the entry reads "what was wrong, now: what was done". A first bullet
// that is not an action is left alone, since no rule can tell whether it describes the old state or the new one; that case is a sentence for the hand-written summary.
const IRREGULAR = new Set(['gave', 'made', 'ran', 'put', 'kept', 'let', 'sent', 'built', 'wrote', 'took', 'set', 'split', 'left', 'began', 'brought', 'found', 'held', 'read', 'told', 'taught', 'drew', 'chose', 'got', 'cut', 'hid', 'broke', 'rebuilt', 'rewrote']);
export const isAction = (subject) => { const w = subject.split(' ')[0].toLowerCase(); return /^[a-z]+ed$/.test(w) || IRREGULAR.has(w); };

// Rows of one group, grouped by the name they carry: a name that appears once is one line, a name that appears twice or more is written once with its lines beneath.
function blockOf(rows, t) {
  const by = new Map();
  for (const r of rows) (by.get(r.name) ?? by.set(r.name, []).get(r.name)).push(r);
  const entry = (r, pad) => {
    const bullets = (r.bullets ?? []).map((b) => b.replace(/^(?:[-*] +)+/, '')).map((b, i) => (i === 0 && !isAction(r.subject) && isAction(b) ? t.now + b : b));
    return { head: r.subject + (r.count ? t.folded(r.count) : ''), sub: bullets.map((b) => pad + '  - ' + b) };
  };
  const out = [];
  for (const [name, list] of by) {
    if (list.length === 1) { const e = entry(list[0], ''); out.push('- **' + name + '**: ' + e.head, ...e.sub); }
    else { out.push('- **' + name + '**'); for (const r of list) { const e = entry(r, '  '); out.push('  - ' + e.head, ...e.sub); } }
  }
  return out;
}
const rowsOf = (list) => foldRuns(list.map((c) => ({ name: nameOf(c.scope), subject: c.subject, bullets: c.bullets ?? [] })));

// The two or three lines that open a Release: what a Maker meets first, then what is inside. A hand-written summary replaces the first line; the second line
// always names the inside groups with their counts, so no summary can say only a number.
export function machineSummary(shown, hidden, t) {
  const first = (() => {
    if (!shown.length) return t.noneVisible;
    const n = (g) => shown.filter((c) => groupOf(c) === g).length;
    const parts = ['breaking', 'feat', 'fix', 'perf'].filter((g) => n(g)).map((g) => n(g) + ' ' + t.kinds[g]);
    const counts = new Map();
    for (const c of shown) { const a = areaOf(c.scope); if (a.id !== 'platform') counts.set(a.id, (counts.get(a.id) ?? 0) + 1); }
    const top = [...counts].sort((a, b) => b[1] - a[1])[0];
    const label = top && top[1] * 2 >= shown.length ? ', ' + t.mostlyIn((AREAS.find((a) => a.id === top[0]) ?? {})[t.lang] ?? top[0]) : '';
    return t.forMakers + parts.join(', ') + label + '.';
  })();
  const by = new Map();
  for (const c of hidden) by.set(insideKey(c), (by.get(insideKey(c)) ?? 0) + 1);
  const second = by.size ? t.insideLine([...by].map(([k, n]) => n + ' ' + (n === 1 && SINGULAR[t.lang][k] ? SINGULAR[t.lang][k] : INSIDE_NAMES[t.lang][k])).join(', ')) : null;
  return { first, second };
}

// release: { version, tag, at, entries }; facts: { commits: [{ type, scope, subject, breaking, bullets }], summary: { en, ko } } from RELEASES.notes.json, or nothing,
// in which case the record's own entries are the commits (no bullets, no internal types). surface: 'release' | 'docs'. lang: 'en' | 'ko' (docs only).
// level: heading depth of the groups (2 for a Release, 3 inside a docs page); prev: the previous tag, for the compare link; repo: https://github.com/<owner>/<name>.
// link: 'url' writes the compare address as it is (GitHub links it itself); 'label' writes a Markdown link named for the two tags, since a bare address is one unbreakable word on a phone.
// A Release opens with its summary, shows what a Maker can meet in open groups and folds every inside group into a GitHub <details> block; the Changelog shows only the open groups.
export function renderBody(release, { surface = 'release', lang = 'en', level = 2, prev = null, repo = null, link = 'url', facts = null } = {}) {
  const lg = surface === 'release' ? 'en' : lang;
  const t = TEXT[lg];
  const h = '#'.repeat(level) + ' ';
  const commits = facts?.commits?.length ? facts.commits : release.entries.map((e) => ({ ...e, bullets: [] }));
  const summary = facts?.summary?.[lg] ?? null;
  const shown = commits.filter(isVisible);
  const hidden = commits.filter((c) => !isVisible(c));
  const out = [];
  const { date, time } = whenOf(release);
  out.push(t.released(date, time), '');
  // The restart root has no commit of its own to list; it is the one version that says what it is, in every surface and language, with the compare link left out since nothing precedes it.
  if (!commits.length && release.version === ROOT_VERSION) return out.concat(['- ' + t.root, '']).join('\n').replace(/\n+$/, '\n');
  if (surface === 'release') {
    const m = machineSummary(shown, hidden, t);
    out.push(summary ?? m.first); if (m.second) out.push(m.second);
    out.push('');
  } else {
    if (summary) out.push(summary, '');
    else if (shown.length) {
      const counts = new Map();
      for (const c of shown) counts.set(areaOf(c.scope).id, (counts.get(areaOf(c.scope).id) ?? 0) + 1);
      const ranked = [...counts].sort((a, b) => b[1] - a[1]);
      const label = (id) => (AREAS.find((a) => a.id === id) ?? { en: 'Other', ko: '그 밖' })[lg];
      if (shown.length >= 3 && ranked[0][1] * 2 >= shown.length) out.push(t.mostly(label(ranked[0][0]), ranked[0][1], shown.length), '');
      else if (ranked.length >= 2) out.push(t.across(ranked.map(([id]) => label(id))), '');
    }
  }
  let lines = 0;
  for (const g of ['breaking', 'feat', 'fix', 'perf']) {
    const list = shown.filter((c) => groupOf(c) === g);
    if (!list.length) continue;
    const rows = rowsOf(list);
    lines += rows.length;
    out.push(h + t.groups[g], '', ...blockOf(rows, t), '');
  }
  if (surface === 'release') {
    for (const k of ['tool', 'test', 'ci', 'docs', 'maint', 'other']) {
      const list = hidden.filter((c) => insideKey(c) === k);
      if (!list.length) continue;
      const rows = rowsOf(list);
      lines += rows.length;
      out.push('<details><summary>' + t.groups[k] + ' (' + list.length + ')</summary>', '', ...blockOf(rows, t), '', '</details>', '');
    }
  } else if (!shown.length) {
    const by = new Map();
    for (const c of hidden) by.set(insideKey(c), (by.get(insideKey(c)) ?? 0) + 1);
    out.push('- ' + t.nothing([...by].map(([k, n]) => INSIDE_NAMES[lg][k] + ' ' + n + (lg === 'ko' ? '건' : '')).join(', ')), '');
    lines += 1;
  } else if (hidden.length) out.push(t.inside(hidden.length), '');
  if (!lines) throw new Error('release ' + release.version + ' has no line to write: a body with no item cannot be built');
  if (repo && prev) { const url = repo + '/compare/' + prev + '...' + release.tag; out.push(t.compare + ': ' + (link === 'label' ? '[' + prev + '...' + release.tag + '](' + url + ')' : url)); }
  return out.join('\n').replace(/\n+$/, '\n');
}

// What a body must hold before it is published or written to a page: the real date on its first line, at least one list line, no heading with nothing under it,
// and for the English Release no Korean (a mixed-language body is a generator fault, not a style). Returns the problems; none means it may go out.
export function checkBody(text, { surface = 'release', lang = 'en' } = {}) {
  const problems = [];
  const lines = text.split('\n');
  const first = surface === 'release' || lang === 'en' ? /^Released \d{4}-\d{2}-\d{2} \d{2}:\d{2} KST\.$/ : /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}\(KST\)에 나왔어요\.$/;
  if (!first.test(lines[0] ?? '')) problems.push('the first line is not the real date and time');
  if (!lines.some((l) => /^- /.test(l))) problems.push('the body has no list line');
  lines.forEach((l, i) => { if (/^#{2,3} /.test(l)) { const next = lines.slice(i + 1).find((x) => x.trim() !== ''); if (!next || /^#{2,3} /.test(next)) problems.push('heading with nothing under it: ' + l); } });
  if (surface === 'release' && /[가-힣]/.test(text)) problems.push('a Release is English only and this body holds Korean');
  return problems;
}
