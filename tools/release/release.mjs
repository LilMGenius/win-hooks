// Release numbering for a DaedalGames repository (canonical copy: LilMSkills repokit assets/release): on every push to main the commits since the last release decide the next semver, and the release is written
// as one entry of RELEASES.json, the single record the Docs Changelog and the GitHub Release notes are made from.
//
// Ported from daedal-games tools/release.mjs (the same rule, the same selftest cases, its base-finding for a rewritten main): Conventional
// Commits with SemVer 0.y.z, feat raises minor, fix and perf raise patch, a breaking change raises minor below 1.0 and major after, and
// docs, test, refactor, chore, ci, build and style alone make no release. What this adds: a record file (daedal-games keeps none), a
// package.json that holds the version only (pnpm has no package-lock.json), and a base that falls back to the record when no tag is
// reachable, so the first release works before any tag exists.
//
//   node tools/release/release.mjs            the plan as JSON: { action: release|none, base, version, level }
//   node tools/release/release.mjs --apply    on a release: package.json version, every plugin manifest's version, one RELEASES.json entry,
//                                             release-notes.md, GITHUB_OUTPUT; the printed plan names every file the version commit carries (files)
//   node tools/release/release.mjs --history <sha> <version>   replay by Seoul day from <sha> (at <version>) up to yesterday and print the entries
//   node tools/release/release.mjs --replay <base> <version> <head>... [--heads <file>] [--files <dir>]
//                                             what the workflow would have written for each pushed head in order, starting from <base> at <version>:
//                                             the bump, the version and the exact bytes the version commit changes (the history surgery's dry run)
//   node tools/release/release.mjs --notes <version> [--lang ko]   the release body of one recorded version (body.mjs)
//   node tools/release/release.mjs --bodies [--level 3]            every recorded version's body in both languages as JSON, for the docs build
//   node tools/release/release.mjs --selftest the rule and the git range reading against a scratch repository

import { readFileSync, writeFileSync, appendFileSync, mkdtempSync, mkdirSync, rmSync, realpathSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { renderBody, checkBody } from './body.mjs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const TAG = /^v(\d+)\.(\d+)\.(\d+)$/;
const SUBJECT = /^([a-z]+)(?:\(([^)]*)\))?(!)?: (.*)$/;
const LEVEL = { feat: 'minor', fix: 'patch', perf: 'patch' };
const RANK = { patch: 1, minor: 2, major: 3 };
export const RECORD = 'RELEASES.json';
// The record holds facts only and no rendered text: per release the version, its tag, the committer time of the head commit it covers (at) and that head's
// full id (through), and per releasable commit its conventional type, scope, subject (the words after 'type(scope): '), breaking flag and full id. Bodies,
// groups, language and dates of a day are made from it when a page or a Release is written, so they can change without touching history. An id names the
// commit only until history is rewritten (a rewrite maps them); nothing reads one as a key, and the compare link is made from tags.
export const SCHEMA = 'coggs/releases@1';
// A component is one independently versioned part of the repository: the paths whose commits count for it, the file that holds its version, its tag
// prefix and its record. A repository has one, the whole repository; a module inside the repository gets its own entry here (paths, versionFile, tagPrefix
// such as 'cloud-v') and the rule, the record and the replay below already take the component, so adding one changes no function.
export const ROOT_COMPONENT = { id: 'coggs', paths: [], versionFile: 'package.json', tagPrefix: 'v', record: RECORD };

// A commit whose files all sit under one of these paths is no release whatever its type: screenshots the pictures workflow refreshes change no product.
export const NO_RELEASE_PATHS = ['docs/images/'];
export function classify({ subject, body = '', files = [] }) {
  if (/^chore\(release\)/.test(subject)) return null;
  if (files.length > 0 && files.every((f) => NO_RELEASE_PATHS.some((p) => f.startsWith(p)))) return null;
  const m = SUBJECT.exec(subject);
  if (!m) return null;
  if (m[3] === '!' || /^BREAKING[ -]CHANGE: /m.test(body)) return 'major';
  return LEVEL[m[1]] ?? null;
}

export function bump(base, commits) {
  let top = null;
  for (const c of commits) {
    const level = classify(c);
    if (level && (!top || RANK[level] > RANK[top])) top = level;
  }
  if (!top) return null;
  const [major, minor, patch] = base;
  if (top === 'major') return { level: top, version: major === 0 ? [0, minor + 1, 0] : [major + 1, 0, 0] };
  if (top === 'minor') return { level: top, version: [major, minor + 1, 0] };
  return { level: top, version: [major, minor, patch + 1] };
}

// The record and the notes are tracked files every clone keeps, and a message can quote an address or an absolute home path (a planted test value, a
// runner's folder, a person's own path), so nothing copied from a message into them carries either: an address outside the reserved example domains,
// .invalid and GitHub's noreply domain reads <address>, and the account folder of a home path reads <name>. The shapes are those the history canary
// and the home-path gate of a repository read, Windows paths with doubled separators included, so a text JSON escaped is read the same.
const ADDRESS = /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g;
const RESERVED_ADDRESS = /@(?:[a-z0-9-]+\.)*(?:example\.(?:com|org|net)(?:\.(?:json|txt|md|toml|ya?ml))?|[a-z0-9-]+\.invalid|users\.noreply\.github\.com)$/i;
const HOME = /((?:[A-Za-z]:(?:\\{1,4}|\/{1,2})|\/)(?:Users|home)(?:\\{1,4}|\/{1,2}))(?!(?:Public|Default)(?![A-Za-z0-9._~-]))[A-Za-z0-9._~-]+/g;
export const scrub = (s) => s.replace(ADDRESS, (a) => (RESERVED_ADDRESS.test(a) ? a : '<address>')).replace(HOME, '$1<name>');
export const unscrubbed = (s) => [...(s.match(ADDRESS) ?? []).filter((a) => !RESERVED_ADDRESS.test(a)), ...(s.match(HOME) ?? [])];

// What a reader of the record sees of one releasable commit: its type, its scope, the subject without the type, and where it came from.
export function entryOf({ subject, body = '', sha = '', files = [] }) {
  const m = SUBJECT.exec(subject);
  if (!m || !classify({ subject, body, files })) return null;
  return { type: m[1], scope: m[2] ?? '', subject: scrub(m[4]), breaking: m[3] === '!' || /^BREAKING[ -]CHANGE: /m.test(body), sha };
}

const git = (cwd, args) => {
  const r = spawnSync('git', args, { cwd, encoding: 'utf8', maxBuffer: 1 << 28 });
  if (r.status !== 0) throw new Error('git ' + args.join(' ') + ': ' + r.stderr.trim());
  return r.stdout;
};
// A file at one commit, or null where that commit has no such file.
const fileAt = (cwd, rev, path) => { const r = spawnSync('git', ['show', rev + ':' + path], { cwd, encoding: 'utf8', maxBuffer: 1 << 28 }); return r.status === 0 ? r.stdout : null; };
const newer = (a, b) => a[0] - b[0] || a[1] - b[1] || a[2] - b[2];
const nums = (v) => v.split('.').map(Number);

function commitsIn(cwd, range, paths = []) {
  const log = git(cwd, ['log', range, '--name-only', '--format=%x1e%H%x1f%cI%x1f%s%x1f%b%x1f', ...(paths.length ? ['--', ...paths] : [])]).split('\x1e').filter(Boolean);
  return log.map((entry) => { const [sha, date, subject, body, names] = entry.split('\x1f'); return { sha, date, subject: subject.trim(), body: body ?? '', files: (names ?? '').split('\n').map((f) => f.trim()).filter(Boolean) }; });
}

export function readRecord(cwd = root) {
  const file = join(cwd, RECORD);
  return existsSync(process.env.COGGS_RELEASES ?? file) ? JSON.parse(readFileSync(process.env.COGGS_RELEASES ?? file, 'utf8')) : { schema: SCHEMA, releases: [] };
}

// The commit a release is counted from: the newest reachable tag; else the commit the record says the package version covered
// (its through field); else the release commit that set the package version; else the whole history.
export function plan(cwd = root) {
  const tags = git(cwd, ['tag', '--merged', 'HEAD', '--list', 'v*', '--sort=-v:refname']).split('\n').filter((t) => TAG.test(t));
  const pkg = JSON.parse(readFileSync(join(cwd, 'package.json'), 'utf8')).version;
  let base = tags[0] ?? null;
  let from = base ? nums(TAG.exec(base).slice(1).join('.')) : nums(pkg);
  let range = base ? base + '..HEAD' : 'HEAD';
  if (!base || newer(nums(pkg), from) > 0) {
    const known = readRecord(cwd).releases.find((r) => r.version === pkg && r.through);
    let sha = '';
    if (known && spawnSync('git', ['merge-base', '--is-ancestor', known.through, 'HEAD'], { cwd }).status === 0) sha = known.through;
    if (!sha) sha = git(cwd, ['log', '-1', '--format=%H', '--fixed-strings', '--grep=chore(release): ', '--grep=v' + pkg, '--all-match', 'HEAD']).trim();
    if (sha) { base = 'v' + pkg; from = nums(pkg); range = sha + '..HEAD'; }
  }
  const commits = commitsIn(cwd, range);
  const next = bump(from, commits);
  if (!next) return { action: 'none', base, version: null, level: null };
  return { action: 'release', base, version: next.version.join('.'), level: next.level, range };
}

// The Seoul calendar day of an ISO commit date.
export const seoulDay = (iso) => new Date(new Date(iso).getTime() + 9 * 3600e3).toISOString().slice(0, 10);

export function releaseOf(version, commits, tagPrefix = ROOT_COMPONENT.tagPrefix) {
  const newest = commits[0];
  return { version, tag: tagPrefix + version, at: newest.date, through: newest.sha, entries: commits.map(entryOf).filter(Boolean) };
}
// The Seoul calendar day a release reads as, from the time of its head commit.
export const dateOf = (release) => seoulDay(release.at);

// Replays a stretch of history by Seoul day: each complete day that holds a releasable commit becomes one release, numbered by the same rule from
// the version before it. The day the history ends on is left out, since it is still open; the next push releases it.
export function history(cwd, since, version, today = seoulDay(new Date().toISOString())) {
  const commits = commitsIn(cwd, since + '..HEAD').reverse();
  const days = new Map();
  for (const c of commits) { const d = seoulDay(c.date); if (!days.has(d)) days.set(d, []); days.get(d).push(c); }
  let current = nums(version);
  const releases = [];
  for (const [day, list] of days) {
    if (day >= today) continue;
    const next = bump(current, list);
    if (!next) continue;
    current = next.version;
    releases.push(releaseOf(current.join('.'), [...list].reverse()));
  }
  return releases;
}

// The body of a release: written by body.mjs from the record entry alone, the one function the GitHub Release and the Docs Changelog both call.
// The facts behind the lines (every commit of the range with the bullets of its message, and a hand-written summary where the lines alone are thin) live in
// RELEASES.notes.json beside the record: { schema, versions: { '<version>': { commits: [{ type, scope, subject, breaking, bullets }], summary: { en, ko } } } }.
// The commits are written once by --apply (or --notes-sync for the past) from git; the summary is the one place a person writes a sentence, and both the
// Release and the Changelog read it from there. A page build has no history to read, which is why the commits are kept rather than looked up.
export const NOTES = 'RELEASES.notes.json';
export const NOTES_SCHEMA = 'coggs/release-notes@1';
// A bullet starts with a capital unless its first word is a file, a path or a flag (body.mjs, tools/readme, --replay), which keep their spelling.
const cap = (s) => (s && /^[a-z]+(?:\s|$)/.test(s) ? s[0].toUpperCase() + s.slice(1) : s);
export const bulletsOf = (body) => body.split('\n').map((l) => l.trim()).filter((l) => /^[-*] /.test(l)).map((l) => cap(l.replace(/^(?:[-*] +)+/, '').trim().replace(/\.$/, ''))).filter(Boolean);
export function factsOf(commits) {
  return commits.map((c) => { const m = /^chore\(release\)/.test(c.subject) ? null : SUBJECT.exec(c.subject); return m ? { type: m[1], scope: m[2] ?? '', subject: scrub(m[4]), breaking: m[3] === '!' || /^BREAKING[ -]CHANGE: /m.test(c.body ?? ''), bullets: bulletsOf(c.body ?? '').map(scrub) } : null; }).filter(Boolean);
}
export function readNotes(cwd = root) {
  const file = process.env.COGGS_NOTES ?? join(cwd, NOTES);
  return existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : { schema: NOTES_SCHEMA, versions: {} };
}
export const notesText = (n) => JSON.stringify({ schema: NOTES_SCHEMA, versions: n.versions }, null, 2) + '\n';
// The versions whose entry, a hand-written summary included, still holds an address or a home folder: the notes are refused while any is left.
export const unscrubbedVersions = (n) => Object.entries(n.versions).filter(([, entry]) => unscrubbed(JSON.stringify(entry)).length > 0).map(([version]) => version);
function refuseUnscrubbed(n) {
  const bad = unscrubbedVersions(n);
  if (bad.length) { console.error('release.mjs: ' + NOTES + ' would keep an address or a home folder in ' + bad.join(', ') + '; write it as <address> or <name>'); process.exit(1); }
}
export function notes(release, options = {}) {
  const facts = options.facts ?? readNotes().versions[release.version] ?? null;
  return renderBody(release, { ...options, facts });
}

// package.json keeps its indentation and final newline: the file is a JSON round trip. A file that already names a version has only that value replaced in
// place, so a manifest's own layout (an inline keywords array another script compares line by line) survives; when the first "version" in the text is not
// the top-level one, the file is written whole.
export function withVersion(text, version) {
  const json = JSON.parse(text);
  if ('version' in json) {
    const inPlace = text.replace(/("version"\s*:\s*)"[^"]*"/, (_, key) => key + JSON.stringify(version));
    if (JSON.stringify(JSON.parse(inPlace)) === JSON.stringify({ ...json, version })) return inPlace;
  }
  // A package.json with no version gets it right after the name, where the file carries it from then on.
  const out = 'version' in json ? { ...json, version } : Object.fromEntries(Object.entries(json).flatMap(([k, v]) => (k === 'name' ? [[k, v], ['version', version]] : [[k, v]])));
  if (!('version' in out)) out.version = version;
  return JSON.stringify(out, null, 2) + '\n';
}

// The plugin manifests a host reads carry the version the release writes, since Codex caches an installed plugin per version and
// a manifest left behind package.json keeps serving the cached copy (the skill-shape research of 2026-12-04). A repository ships one version, so every
// plugin in it takes the version: the root, each folder a marketplace entry sources from this repository ("./plugins/x", or { source: 'local', path }), and
// each folder holding a plugin manifest among the tracked files the caller passes (a folder under fixtures/ is test data and is left alone). In each,
// every manifest that exists takes the version, after its name when it had none, and so does the package.json of a nested plugin; every marketplace entry
// with a source in this repository takes it when it already names one. A plugin a marketplace fetches from elsewhere keeps its own version.
export const MANIFESTS = ['.claude-plugin/plugin.json', '.codex-plugin/plugin.json', 'plugin.json'];
export const MARKETPLACES = ['.claude-plugin/marketplace.json', '.agents/plugins/marketplace.json'];
// The folder a marketplace source names in this repository ('' for the root), or null for a source elsewhere.
const localFolder = (source) => {
  const path = typeof source === 'string' ? source : source?.path;
  return typeof path === 'string' && (path === '.' || path.startsWith('./')) ? path.replace(/^\.\/?/, '').replace(/\/+$/, '') : null;
};
const NESTED_MANIFEST = /^(.+)\/(?:\.claude-plugin|\.codex-plugin)\/plugin\.json$/;
export function pluginFolders(read, files = []) {
  const folders = new Set(['']);
  for (const path of MARKETPLACES) {
    const text = read(path);
    for (const entry of text === null ? [] : JSON.parse(text).plugins ?? []) { const folder = localFolder(entry.source); if (folder !== null) folders.add(folder); }
  }
  for (const file of files) { const m = NESTED_MANIFEST.exec(file); if (m && !m[1].split('/').includes('fixtures')) folders.add(m[1]); }
  return [...folders];
}
// What the version moves besides package.json and the record: { path: text } for each manifest read(path) returns (null when absent) whose version differs.
// files is the repository's tracked file list; without it only the root and the folders a marketplace names are found.
export function manifestsWith(read, version, files = []) {
  const out = {};
  for (const folder of pluginFolders(read, files)) {
    for (const name of folder ? [...MANIFESTS, 'package.json'] : MANIFESTS) {
      const path = folder ? folder + '/' + name : name;
      const text = read(path);
      if (text !== null && JSON.parse(text).version !== version) out[path] = withVersion(text, version);
    }
  }
  for (const path of MARKETPLACES) {
    const text = read(path);
    if (text === null) continue;
    const json = JSON.parse(text);
    const stale = (entry) => localFolder(entry.source) !== null && 'version' in entry && entry.version !== version;
    if ((json.plugins ?? []).some(stale)) out[path] = JSON.stringify({ ...json, plugins: json.plugins.map((entry) => (stale(entry) ? { ...entry, version } : entry)) }, null, 2) + '\n';
  }
  return out;
}

// https://github.com/<owner>/<name> of the origin remote, or null when there is none.
function repoUrl(cwd) {
  const r = spawnSync('git', ['remote', 'get-url', 'origin'], { cwd, encoding: 'utf8' });
  const m = r.status === 0 ? /github\.com[:/]([^/]+\/[^/.]+?)(?:\.git)?\s*$/.exec(r.stdout) : null;
  return m ? 'https://github.com/' + m[1] : null;
}

const sha256 = (text) => createHash('sha256').update(text).digest('hex');

// What the workflow would have written for each pushed head, in order, with no repository state but the commits: the replay keeps the version file and
// the record as the strings the workflow would have committed. A range that holds no releasable commit writes nothing and joins the next range.
export function replay(cwd, { base, version, heads, component = ROOT_COMPONENT }) {
  const baseDate = git(cwd, ['log', '-1', '--format=%cI', base]).trim();
  let pkg = withVersion(git(cwd, ['show', base + ':' + component.versionFile]), version);
  let record = { schema: SCHEMA, releases: [{ version, tag: component.tagPrefix + version, at: baseDate, through: git(cwd, ['rev-parse', base]).trim(), entries: [] }] };
  let current = nums(version), since = base;
  const steps = [];
  for (const head of heads) {
    const commits = commitsIn(cwd, since + '..' + head, component.paths);
    const next = bump(current, commits);
    if (!next) { steps.push({ head, action: 'none', commits: commits.length }); continue; }
    const release = releaseOf(next.version.join('.'), commits);
    const nextPkg = withVersion(pkg, release.version);
    const nextRecord = withRelease(record, release);
    const recordText = JSON.stringify(nextRecord, null, 2) + '\n';
    const manifests = Object.entries(manifestsWith((path) => fileAt(cwd, head, path), release.version, git(cwd, ['ls-tree', '-r', '--name-only', head]).split('\n').filter(Boolean))).map(([path, text]) => [path, { before: sha256(fileAt(cwd, head, path)), after: sha256(text), text }]);
    steps.push({
      head, action: 'release', level: next.level, from: current.join('.'), version: release.version, tag: release.tag, at: release.at, date: dateOf(release), commits: commits.length, entries: release.entries.length,
      files: {
        [component.versionFile]: { before: sha256(pkg), after: sha256(nextPkg), change: ['-  "version": "' + current.join('.') + '"', '+  "version": "' + release.version + '"'], text: nextPkg },
        [component.record]: { before: sha256(JSON.stringify(record, null, 2) + '\n'), after: sha256(recordText), bytes: Buffer.byteLength(recordText), addedEntries: release.entries.length, text: recordText },
        ...Object.fromEntries(manifests),
      },
      notes: notes(release),
    });
    pkg = nextPkg; record = nextRecord; current = next.version; since = head;
  }
  return steps;
}

export function withRelease(record, release) {
  if (record.releases.some((r) => r.version === release.version)) throw new Error('release ' + release.version + ' is already in the record');
  return { schema: SCHEMA, releases: [release, ...record.releases] };
}

function selftest() {
  const fails = [];
  const expect = (name, got, want) => { if (JSON.stringify(got) !== JSON.stringify(want)) fails.push(name + ': got ' + JSON.stringify(got) + ', want ' + JSON.stringify(want)); };
  expect('feat', classify({ subject: 'feat(x): a thing was missing' }), 'minor');
  expect('fix', classify({ subject: 'fix(x): a thing broke' }), 'patch');
  expect('perf', classify({ subject: 'perf(x): a thing was slow' }), 'patch');
  expect('docs', classify({ subject: 'docs(x): a page was stale' }), null);
  expect('bang', classify({ subject: 'refactor(x)!: a key moved' }), 'major');
  expect('body breaking', classify({ subject: 'fix(x): a key moved', body: '- a\n\nBREAKING CHANGE: key renamed\n' }), 'major');
  expect('release commit', classify({ subject: 'chore(release): v0.2.0' }), null);
  expect('screenshots only', classify({ subject: 'feat(x): new pictures', files: ['docs/images/a.webp', 'docs/images/b.webp'] }), null);
  expect('screenshots and code', classify({ subject: 'fix(x): a', files: ['docs/images/a.webp', 'apps/a.ts'] }), 'patch');
  expect('a commit with no file list counts by its type', classify({ subject: 'fix(x): a' }), 'patch');
  expect('merge', classify({ subject: "Merge branch 'a' into main" }), null);
  expect('0.x breaking', bump([0, 3, 4], [{ subject: 'feat(x)!: a' }]), { level: 'major', version: [0, 4, 0] });
  expect('1.x breaking', bump([1, 3, 4], [{ subject: 'feat(x)!: a' }]), { level: 'major', version: [2, 0, 0] });
  expect('highest wins', bump([0, 3, 4], [{ subject: 'fix(x): a' }, { subject: 'feat(x): b' }, { subject: 'docs(x): c' }]), { level: 'minor', version: [0, 4, 0] });
  expect('patch', bump([0, 3, 4], [{ subject: 'fix(x): a' }]), { level: 'patch', version: [0, 3, 5] });
  expect('docs only', bump([0, 3, 4], [{ subject: 'docs(x): a' }, { subject: 'chore(x): b' }]), null);
  expect('entry', entryOf({ subject: 'fix(play): the shelf had no end', sha: 'abcdef0123456' }), { type: 'fix', scope: 'play', subject: 'the shelf had no end', breaking: false, sha: 'abcdef0123456' });
  expect('entry of docs', entryOf({ subject: 'docs(x): a page' }), null);
  expect('entry breaking keeps its type and sets the flag', [entryOf({ subject: 'feat(x)!: a key moved' })?.type, entryOf({ subject: 'feat(x)!: a key moved' })?.breaking], ['feat', true]);
  expect('a record entry holds facts only', Object.keys(entryOf({ subject: 'fix(x): a', sha: 'a' })), ['type', 'scope', 'subject', 'breaking', 'sha']);
  // Built from parts, so this file holds no address or home path of its own for a history canary to read.
  const planted = 'planted' + '@' + 'notexample.com', windowsHome = ['C:', 'Users', 'someone', 'x'].join('\\'), posixHome = '/' + ['home', 'someone', 'y'].join('/');
  const copied = factsOf([{ subject: 'fix(x): ' + planted + ' was quoted', body: '- plants ' + planted + ' beside ' + windowsHome + ' and ' + posixHome + '\n- keeps git@git.example.com, a@b.invalid and C:\\Users\\Public\n' }])[0];
  expect('a copied subject drops an address', copied.subject, '<address> was quoted');
  expect('a copied bullet drops an address and a home folder', copied.bullets, ['Plants <address> beside C:\\Users\\<name>\\x and /home/<name>/y', 'Keeps git@git.example.com, a@b.invalid and C:\\Users\\Public']);
  expect('a record subject drops an address', entryOf({ subject: 'fix(x): ' + planted + ' was quoted', sha: 'a' }).subject, '<address> was quoted');
  expect('scrubbed notes hold nothing to refuse', unscrubbedVersions({ versions: { '0.2.0': copied } }), []);
  expect('a summary that keeps an address is refused', unscrubbedVersions({ versions: { '0.2.0': { commits: [], summary: { en: 'Ask ' + planted } } } }), ['0.2.0']);
  expect('a JSON escaped home path is read', unscrubbed(JSON.stringify(windowsHome)).length, 1);
  expect('a release holds facts only', Object.keys(releaseOf('0.2.0', [{ subject: 'fix(x): a', sha: 'a', date: '2026-11-24T10:00:00+09:00' }])), ['version', 'tag', 'at', 'through', 'entries']);
  expect('seoul day', seoulDay('2026-11-24T20:30:00+00:00'), '2026-11-25');
  expect('seoul day offset', seoulDay('2026-11-25T00:30:00+09:00'), '2026-11-25');
  const sample = JSON.stringify({ name: 'a', version: '0.1.0' }, null, 2) + '\n';
  expect('withVersion', JSON.parse(withVersion(sample, '0.2.0')), { name: 'a', version: '0.2.0' });
  expect('roundtrip', withVersion(sample, '0.1.0'), sample);
  const plugin = JSON.stringify({ name: 'a', description: 'b' }, null, 2) + '\n';
  const market = JSON.stringify({ name: 'm', plugins: [{ name: 'a', source: './', version: '0.1.0' }, { name: 'b', source: './plugins/b', version: '1.4.0' }, { name: 'c', source: { source: 'local', path: '.' }, version: '0.1.0' }, { name: 'd', source: { source: 'github', repo: 'example/d' }, version: '3.0.0' }] }, null, 2) + '\n';
  const nested = '{\n  "name": "b",\n  "version": "1.4.0",\n  "keywords": ["x","y"]\n}\n';
  const files = { '.claude-plugin/plugin.json': plugin, '.codex-plugin/plugin.json': withVersion(plugin, '0.2.0'), '.claude-plugin/marketplace.json': market, 'plugins/b/.codex-plugin/plugin.json': nested, 'plugins/b/.claude-plugin/plugin.json': nested, 'plugins/b/package.json': JSON.stringify({ name: '@x/b', version: '1.4.0' }, null, 2) + '\n', 'tools/e/.claude-plugin/plugin.json': nested, 'test/fixtures/f/.claude-plugin/plugin.json': nested };
  const moved = manifestsWith((path) => files[path] ?? null, '0.2.0', Object.keys(files));
  expect('a manifest with no version gets it after its name', Object.keys(JSON.parse(moved['.claude-plugin/plugin.json'])), ['name', 'version', 'description']);
  expect('every plugin manifest in the repository moves, nested ones and the package.json beside them included, and one already at the version is not rewritten', Object.keys(moved).sort(), ['.claude-plugin/marketplace.json', '.claude-plugin/plugin.json', 'plugins/b/.claude-plugin/plugin.json', 'plugins/b/.codex-plugin/plugin.json', 'plugins/b/package.json', 'tools/e/.claude-plugin/plugin.json']);
  expect('a nested manifest keeps its own layout', moved['plugins/b/.codex-plugin/plugin.json'], nested.replace('1.4.0', '0.2.0'));
  expect('every local plugin entry moves and a plugin from elsewhere keeps its own version', JSON.parse(moved['.claude-plugin/marketplace.json']).plugins.map((entry) => entry.version), ['0.2.0', '0.2.0', '0.2.0', '3.0.0']);
  expect('a marketplace names a nested plugin with no file list', Object.keys(manifestsWith((path) => files[path] ?? null, '0.2.0')).filter((path) => path.startsWith('plugins/')).sort(), ['plugins/b/.claude-plugin/plugin.json', 'plugins/b/.codex-plugin/plugin.json', 'plugins/b/package.json']);
  expect('no manifest moves nothing', manifestsWith(() => null, '0.2.0'), {});
  expect('record prepends', withRelease({ releases: [{ version: '0.1.0' }] }, { version: '0.2.0' }).releases.map((r) => r.version), ['0.2.0', '0.1.0']);
  try { withRelease({ releases: [{ version: '0.2.0' }] }, { version: '0.2.0' }); fails.push('a repeated version must be refused'); } catch { /* expected */ }

  // A hook that runs this selftest exports GIT_DIR and GIT_INDEX_FILE for the caller's repository, so every git call below would land there.
  for (const key of Object.keys(process.env)) if (key.startsWith('GIT_')) delete process.env[key];
  const dir = mkdtempSync(join(tmpdir(), 'release-'));
  try {
    const run = (...args) => git(dir, ['-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'commit.gpgsign=false', '-c', 'tag.gpgsign=false', ...args]);
    const at = (iso, ...args) => { const r = spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'commit.gpgsign=false', ...args], { cwd: dir, encoding: 'utf8', env: { ...process.env, GIT_AUTHOR_DATE: iso, GIT_COMMITTER_DATE: iso } }); if (r.status !== 0) throw new Error(r.stderr); };
    run('init', '-q');
    writeFileSync(join(dir, 'package.json'), '{"version":"0.1.0"}\n');
    mkdirSync(join(dir, '.claude-plugin'));
    writeFileSync(join(dir, '.claude-plugin', 'plugin.json'), '{"name":"t","version":"0.1.0"}\n');
    mkdirSync(join(dir, 'plugins', 'n', '.codex-plugin'), { recursive: true });
    writeFileSync(join(dir, 'plugins', 'n', '.codex-plugin', 'plugin.json'), '{"name":"n","version":"1.18.0"}\n');
    run('add', '.');
    at('2026-11-24T10:00:00+09:00', 'commit', '-q', '-m', 'chore(release): restarted at v0.1.0');
    const root0 = run('rev-parse', 'HEAD').trim();
    expect('no tag: counts from the release commit of the package version', plan(dir), { action: 'none', base: 'v0.1.0', version: null, level: null });
    at('2026-11-24T11:00:00+09:00', 'commit', '-q', '--allow-empty', '-m', 'docs(x): a page was stale');
    expect('docs only', plan(dir).action, 'none');
    at('2026-11-24T12:00:00+09:00', 'commit', '-q', '--allow-empty', '-m', 'feat(play): the shelf had no end');
    at('2026-11-24T23:00:00+09:00', 'commit', '-q', '--allow-empty', '-m', 'fix(make): a prompt was lost');
    at('2026-11-25T09:00:00+09:00', 'commit', '-q', '--allow-empty', '-m', 'fix(arena): a pick was lost');
    expect('feat since the root', plan(dir), { action: 'release', base: 'v0.1.0', version: '0.2.0', level: 'minor', range: root0 + '..HEAD' });
    const days = history(dir, root0, '0.1.0', '2026-11-25');
    expect('history replays complete days only', days.map((r) => [r.version, dateOf(r), r.entries.length]), [['0.2.0', '2026-11-24', 2]]);
    expect('history entries are newest first', days[0].entries.map((e) => e.scope), ['make', 'play']);
    expect('history through is the last commit of the day', days[0].through, run('rev-parse', 'HEAD~1').trim());
    // The replay over pushed heads: a range with no releasable commit writes nothing and joins the next; each release names its version and bytes.
    const heads = ['HEAD~3', 'HEAD~2', 'HEAD~1', 'HEAD'].map((x) => run('rev-parse', x).trim());
    const steps = replay(dir, { base: root0, version: '0.1.0', heads });
    expect('replay actions', steps.map((x) => [x.action, x.version ?? null, x.from ?? null]), [['none', null, null], ['release', '0.2.0', '0.1.0'], ['release', '0.2.1', '0.2.0'], ['release', '0.2.2', '0.2.1']]);
    expect('replay package bytes', JSON.parse(steps[1].files['package.json'].text), { version: '0.2.0' });
    expect('replay moves the root plugin manifest with the package', JSON.parse(steps[1].files['.claude-plugin/plugin.json'].text), { name: 't', version: '0.2.0' });
    expect('replay moves a nested plugin manifest no marketplace lists', JSON.parse(steps[1].files['plugins/n/.codex-plugin/plugin.json']?.text ?? 'null'), { name: 'n', version: '0.2.0' });
    expect('replay keeps the later range from its own head', steps[2].commits, 1);
    expect('replay record grows by the range', JSON.parse(steps[2].files['RELEASES.json'].text).releases.map((r) => r.version), ['0.2.1', '0.2.0', '0.1.0']);
    expect('replay none then joined range counts the skipped commit', steps[1].commits, 2);
    expect('versionless package.json gets it after the name', withVersion('{"name":"a","b":1}', '0.1.0'), '{\n  "name": "a",\n  "version": "0.1.0",\n  "b": 1\n}\n');
    // The record: package 0.2.0 covered the work through the last commit of 11-24; with no tag the next release counts from there.
    writeFileSync(join(dir, 'package.json'), '{"version":"0.2.0"}\n');
    writeFileSync(join(dir, RECORD), JSON.stringify({ releases: days }));
    run('add', '.');
    at('2026-11-25T10:00:00+09:00', 'commit', '-q', '-m', 'chore(release): v0.2.0');
    expect('no tag: counts from the record', plan(dir), { action: 'release', base: 'v0.2.0', version: '0.2.1', level: 'patch', range: days[0].through + '..HEAD' });
    run('tag', 'v0.2.0', days[0].through);
    expect('a tag wins when it is newer than nothing', plan(dir).base, 'v0.2.0');
    at('2026-11-25T11:00:00+09:00', 'commit', '-q', '--allow-empty', '-m', 'feat(x): another thing');
    expect('tagged: feat since the tag', plan(dir).version, '0.3.0');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
  for (const f of fails) console.error('release selftest: ' + f);
  if (fails.length) process.exit(1);
  console.log('release selftest: ok');
}

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const arg = process.argv[2];
  if (arg === '--selftest') selftest();
  else if (arg === '--notes') {
    // The body of one recorded version, the same text the release workflow publishes.
    const version = process.argv[3];
    const lang = process.argv.includes('--lang') ? process.argv[process.argv.indexOf('--lang') + 1] : 'en';
    const surface = process.argv.includes('--docs') ? 'docs' : 'release';
    const releases = readRecord(root).releases;
    const i = releases.findIndex((x) => x.version === version);
    if (i < 0) { console.error('release.mjs: the record has no version ' + version); process.exit(1); }
    const text = notes(releases[i], { surface, lang, prev: releases[i + 1]?.tag ?? null, repo: repoUrl(root) });
    const bad = checkBody(text, { surface, lang });
    if (bad.length) { console.error('release.mjs: the body of ' + version + ' is refused: ' + bad.join('; ')); process.exit(1); }
    process.stdout.write(text);
  } else if (arg === '--shortest') {
    // The last step of any backfill or rewrite: the shortest bodies first, so a thin one is read by a person before it is called done.
    const n = Number(process.argv[3]) || 20;
    const releases = readRecord(root).releases, kept = readNotes(root);
    const rows = releases.map((rel, i) => { const b = notes(rel, { prev: releases[i + 1]?.tag ?? null, repo: repoUrl(root), facts: kept.versions[rel.version] ?? null }); return { version: rel.version, chars: b.length, body: b }; }).sort((a, b) => a.chars - b.chars).slice(0, n);
    for (const r of rows) console.log('=== v' + r.version + ' (' + r.chars + ' chars)\n' + r.body);
  } else if (arg === '--notes-sync') {
    // Writes RELEASES.notes.json for every recorded version that has none, from git: the commits between the previous tag and this one with the bullets of
    // their messages. A version already there keeps what it has (a hand-written summary lives in that entry).
    const releases = readRecord(root).releases;
    const have = readNotes(root);
    for (let i = 0; i < releases.length - 1; i++) {
      const rel = releases[i];
      if (have.versions[rel.version]) continue;
      have.versions[rel.version] = { commits: factsOf(commitsIn(root, releases[i + 1].tag + '..' + rel.tag)) };
    }
    refuseUnscrubbed(have);
    writeFileSync(join(root, NOTES), notesText(have));
    console.log('release.mjs: ' + Object.keys(have.versions).length + ' versions in ' + NOTES);
  } else if (arg === '--bodies') {
    // Every recorded version with a change, newest first, as JSON: what the Docs Changelog is built from (level 3 headings inside a page).
    const releases = readRecord(root).releases;
    const level = Number(process.argv[process.argv.indexOf('--level') + 1]) || 3;
    const repo = repoUrl(root), kept = readNotes(root);
    const rows = releases.map((rel, i) => ({ rel, prev: releases[i + 1]?.tag ?? null })).map(({ rel, prev }) => ({ version: rel.version, tag: rel.tag, at: rel.at, changes: rel.entries.length, en: notes(rel, { surface: 'docs', lang: 'en', level, prev, repo, link: 'label', facts: kept.versions[rel.version] ?? null }), ko: notes(rel, { surface: 'docs', lang: 'ko', level, prev, repo, link: 'label', facts: kept.versions[rel.version] ?? null }) }));
    process.stdout.write(JSON.stringify(rows));
  } else if (arg === '--replay') {
    const args = process.argv.slice(3);
    const flag = (name) => { const i = args.indexOf(name); if (i < 0) return null; const [v] = args.splice(i, 2).slice(1); return v; };
    const headsFile = flag('--heads'), filesDir = flag('--files');
    const [base, version, ...rest] = args;
    const heads = [...rest, ...(headsFile ? readFileSync(headsFile, 'utf8').split(/\s+/).filter(Boolean) : [])];
    if (!base || !version || !heads.length) { console.error('usage: release.mjs --replay <base> <version> <head>... [--heads <file>] [--files <dir>]'); process.exit(2); }
    const steps = replay(root, { base, version, heads });
    if (filesDir) for (const st of steps.filter((x) => x.action === 'release')) {
      const d = join(filesDir, st.version); mkdirSync(d, { recursive: true });
      for (const [name, f] of Object.entries(st.files)) { mkdirSync(dirname(join(d, name)), { recursive: true }); writeFileSync(join(d, name), f.text); }
      writeFileSync(join(d, 'release-notes.md'), st.notes);
    }
    console.log(JSON.stringify(steps.map(({ files, notes: n, ...rest2 }) => ({ ...rest2, files: Object.fromEntries(Object.entries(files ?? {}).map(([k, { text, ...f }]) => [k, f])) })), null, 2));
  } else if (arg === '--history') {
    const [since, version] = process.argv.slice(3);
    console.log(JSON.stringify(history(root, since, version), null, 2));
  } else {
    const result = plan();
    if (arg === '--apply' && result.action === 'release') {
      const commits = commitsIn(root, result.range);
      const release = releaseOf(result.version, commits);
      const pkgFile = join(root, 'package.json');
      writeFileSync(pkgFile, withVersion(readFileSync(pkgFile, 'utf8'), result.version));
      const manifests = manifestsWith((path) => (existsSync(join(root, path)) ? readFileSync(join(root, path), 'utf8') : null), result.version, git(root, ['ls-files']).split('\n').filter(Boolean));
      for (const [path, text] of Object.entries(manifests)) writeFileSync(join(root, path), text);
      result.files = ['package.json', RECORD, NOTES, ...Object.keys(manifests)];
      const prevTag = readRecord(root).releases[0]?.tag ?? null;
      writeFileSync(join(root, RECORD), JSON.stringify(withRelease(readRecord(root), release), null, 2) + '\n');
      // The facts of the range (bullets included) join RELEASES.notes.json in the same commit; the Release is the English, every-change body, and it is
      // refused here, before any commit, when it has no line, mixes languages or lacks the date.
      const facts = { commits: factsOf(commits) };
      const kept = readNotes(root);
      kept.versions = { [release.version]: facts, ...kept.versions };
      refuseUnscrubbed(kept);
      writeFileSync(join(root, NOTES), notesText(kept));
      const body = notes(release, { surface: 'release', prev: prevTag, repo: repoUrl(root), facts });
      const bad = checkBody(body, { surface: 'release' });
      if (bad.length) { console.error('release.mjs: the body of ' + release.version + ' is refused: ' + bad.join('; ')); process.exit(1); }
      writeFileSync(join(root, 'release-notes.md'), body);
    }
    if (arg === '--apply' && process.env.GITHUB_OUTPUT) appendFileSync(process.env.GITHUB_OUTPUT, 'action=' + result.action + '\nversion=' + (result.version ?? '') + '\n');
    console.log(JSON.stringify(result));
  }
}
