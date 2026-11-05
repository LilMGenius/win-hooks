// Every completion mark names evidence that drives the current entry point, the agenv CLI. A status
// mark records a measurement of one implementation, so when the Node CLI replaced the PowerShell
// scripts (CLI_BASE) every mark earned before it dropped to unverified until measured again. The gate
// fails a ROADMAP Done row or a ✅ Full program in support.json whose evidence is missing, names a
// path this repository does not hold, rests on scripts/*.ps1 alone, or cites a revision that is not
// an ancestor of HEAD or predates CLI_BASE; it also fails a ✅ capture the CLI never declares (a
// settings file outside adapters/profile-files.json, a manifest key src/lists.mjs does not cover),
// and a verified adapter cell whose revision predates CLI_BASE.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { COVERAGE } from '../src/lists.mjs';
import { loadSupport } from '../src/inventory.mjs';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
// feat(cli): environment commands followed different execution paths, where agenv became the entry point.
const CLI_BASE = '41d2f6a';
const read = (rel) => readFileSync(path.join(ROOT, rel), 'utf8');
const git = (...args) => execFileSync('git', ['-C', ROOT, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
const shallow = () => git('rev-parse', '--is-shallow-repository') === 'true';
const ancestor = (a, b) => { try { git('merge-base', '--is-ancestor', a, b); return true; } catch { return false; } };
const seen = new Map();
const gitRevision = (rev) => { if (!seen.has(rev)) seen.set(rev, ancestor(rev, 'HEAD') && ancestor(CLI_BASE, rev)); return seen.get(rev); };

// The Done rows of the ROADMAP Work table, each with the backticked paths and the revisions its Proof cell names.
export function doneRows(roadmap) {
  const lines = roadmap.slice(roadmap.indexOf('## Work')).split('\n').filter((l) => l.startsWith('|'));
  const cells = (l) => l.slice(1, -1).split('|').map((c) => c.trim());
  const head = cells(lines[0]);
  const at = { work: head.indexOf('Work'), status: head.indexOf('Status'), proof: head.indexOf('Proof') };
  return lines.slice(2).map(cells).filter((c) => /Done/.test(c[at.status])).map((c) => {
    const proof = at.proof < 0 ? '' : c[at.proof];
    return { claim: 'ROADMAP ' + c[0] + ' ' + c[at.work].slice(0, 60), evidence: [...proof.matchAll(/`([^`\s]+)`/g)].map((m) => m[1]), revisions: [...proof.matchAll(/\b[0-9a-f]{7,40}\b/g)].map((m) => m[0]) };
  });
}

// The ✅ Full programs of support.json, with their evidence and revision.
export function fullPrograms(registry) {
  return registry.programs.filter((p) => p.level === 'full').map((p) => ({ claim: 'support ' + p.name, evidence: p.evidence ?? [], revisions: p.revision ? [p.revision] : [], captures: p.captures }));
}

// One problem line per broken claim. exists(path) and revisionOk(rev) stand in for the checkout and git.
export function claimProblems(claims, { exists, revisionOk, declared }) {
  const out = [];
  for (const c of claims) {
    if (!c.evidence.length) out.push(c.claim + ': no evidence');
    for (const e of c.evidence) if (!exists(e)) out.push(c.claim + ': evidence ' + e + ' does not exist');
    if (c.evidence.length && c.evidence.every((e) => /^scripts\/.*\.ps1$/.test(e))) out.push(c.claim + ': evidence is only PowerShell scripts, which the CLI does not run');
    if (!c.revisions.length) out.push(c.claim + ': no revision');
    for (const r of c.revisions) if (!revisionOk(r)) out.push(c.claim + ': revision ' + r + ' is not an ancestor of HEAD at or after ' + CLI_BASE);
    for (const ref of c.captures ?? []) if (!declared(ref)) out.push(c.claim + ': ' + ref + ' is not something agenv save or load handles');
  }
  return out;
}

// A capture the CLI declares: a settings file or folder in adapters/profile-files.json, or a
// manifest section src/lists.mjs covers for save or load.
function cliDeclared() {
  const adapters = JSON.parse(read('adapters/profile-files.json')).adapters;
  const files = new Set(Object.values(adapters).flatMap((a) => (a.files ?? []).map((f) => f.repo)));
  const dirs = new Set(Object.values(adapters).flatMap((a) => (a.dirs ?? []).map((d) => d.repo)));
  return (ref) => {
    const [kind, value] = [ref.slice(0, ref.indexOf(':')), ref.slice(ref.indexOf(':') + 1)];
    if (kind === 'files') return files.has(value);
    if (kind === 'dirs') return dirs.has(value);
    const c = COVERAGE[value.split('.')[0]];
    return Boolean(c && (c.save.how || c.load.how || c.save.excluded));
  };
}

function realClaims({ roadmap = read('docs/ROADMAP.md'), registry = JSON.parse(read('support.json')) } = {}) {
  return [...doneRows(roadmap), ...fullPrograms(registry)];
}
const real = () => ({ exists: (p) => existsSync(path.join(ROOT, p)), revisionOk: gitRevision, declared: cliDeclared() });

test('every Done row and every ✅ program names current evidence for the CLI', (t) => {
  if (shallow()) return t.skip('a shallow clone cannot answer ancestry');
  assert.deepEqual(claimProblems(realClaims(), real()), []);
});

test('every verified adapter cell was recorded at or after the CLI took over', (t) => {
  if (shallow()) return t.skip('a shallow clone cannot answer ancestry');
  const stale = loadSupport().cells.filter((c) => c.status === 'verified').filter((c) => !c.evidence || !gitRevision(c.revision)).map((c) => [c.adapter, c.os, c.operation, c.revision].join(' '));
  assert.deepEqual(stale, []);
});

test('a planted violation of each kind turns the gate red', () => {
  const env = { exists: (p) => p !== 'test/gone.test.mjs', revisionOk: (r) => r !== 'deadbeefdead', declared: (ref) => ref !== 'files:configs/gnupg/gpg-agent.conf' && ref !== 'key:tasks.omoShims' };
  const ok = { claim: 'ok', evidence: ['test/save.test.mjs'], revisions: ['360fe8d6448f'] };
  assert.deepEqual(claimProblems([ok], env), []);
  const planted = [
    { claim: 'a', evidence: [], revisions: ['360fe8d6448f'] },
    { claim: 'b', evidence: ['test/gone.test.mjs'], revisions: ['360fe8d6448f'] },
    { claim: 'c', evidence: ['scripts/snapshot.ps1', 'scripts/bootstrap.ps1'], revisions: ['360fe8d6448f'] },
    { claim: 'd', evidence: ['test/save.test.mjs'], revisions: ['deadbeefdead'] },
    { claim: 'e', evidence: ['test/save.test.mjs'], revisions: [] },
    { ...ok, claim: 'f', captures: ['files:configs/gnupg/gpg-agent.conf', 'key:tasks.omoShims'] },
  ];
  assert.deepEqual(claimProblems(planted, env).map((p) => p.split(':')[0]), ['a', 'b', 'c', 'd', 'e', 'f', 'f']);
  const roadmap = '## Work\n\n| # | Work | Status | Proof | Lands in |\n| --- | --- | --- | --- | --- |\n| 1 | x | ✅ Done | | `scripts/a.ps1` |\n| 2 | y | 🔨 In progress | | |\n';
  assert.deepEqual(doneRows(roadmap), [{ claim: 'ROADMAP 1 x', evidence: [], revisions: [] }]);
});

test('the real gate is red on a revision older than the CLI and on the PowerShell-era registry', (t) => {
  if (shallow()) return t.skip('a shallow clone cannot answer ancestry');
  const first = git('rev-list', '--max-parents=0', 'HEAD').split('\n')[0];
  assert.equal(gitRevision(first), false, 'the first commit predates the CLI');
  assert.equal(gitRevision(git('rev-parse', CLI_BASE + '^')), false, 'the parent of the CLI commit predates it');
  // The registry and roadmap as they stood before this gate: no ✅ program named evidence, and no Done row a proof.
  const before = realClaims({ roadmap: git('show', '360fe8d:docs/ROADMAP.md'), registry: JSON.parse(git('show', '360fe8d:support.json')) });
  const red = claimProblems(before, real());
  assert.ok(red.some((p) => /GnuPG: files:configs\/gnupg\/gpg-agent\.conf/.test(p)), red.join('\n'));
  assert.ok(red.some((p) => /omo \(LazyCodex\): key:tasks\.omoShims/.test(p)));
  assert.ok(red.some((p) => /^ROADMAP 4 .*: no evidence/.test(p)));
});

