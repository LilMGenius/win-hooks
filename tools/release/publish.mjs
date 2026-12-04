// Publishes one release as the workflow does: plan from the checked-out main, write the version commit with the compare-and-swap on the SHA the plan
// was derived from, tag it, create the GitHub Release. The race it closes: a push that lands between the plan and the commit must never be
// overwritten by files derived from an older main. The commit names the checked-out SHA as expectedHeadOid, so GitHub refuses it when main moved;
// the run then refreshes to the new main, plans again (bounded tries) and writes what that main needs. A tag is never moved: an existing tag on
// another commit stops the run, and a run on a head that is already released plans nothing.
//   node tools/release/publish.mjs            needs GH_TOKEN (the Ping app token), GITHUB_REPOSITORY, GITHUB_REF_NAME and a checkout of the branch
import { spawnSync } from 'node:child_process';
import { readFileSync, writeFileSync, appendFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { checkBody } from './body.mjs';

export const MAX_TRIES = 4;
export class HeadMoved extends Error {}

// The steps with the outside world, injectable: plan reads the checkout, commit writes the version commit on a named head, refresh moves the checkout to the
// branch's current head, tag creates a tag that must not exist yet, release publishes the notes.
export async function publish({ plan, headOf, commit, refresh, tagAt, createTag, createRelease, untagged = () => null, check = () => [], log = () => {} }) {
  // A run that died between the version commit and its tag leaves a release commit with no tag on the head: the next run finishes that release
  // before it plans anything, so a re-run is the repair and nothing is written twice.
  // A body is checked before anything is written or published: no list line, no real date, a heading with nothing under it or Korean in an English Release stops the run.
  const refuse = (version, text) => { const bad = check(text); if (bad.length) throw new Error('the release body of v' + version + ' is refused: ' + bad.join('; ')); };
  const orphan = untagged();
  if (orphan) {
    refuse(orphan.version, orphan.notes);
    if (!tagAt(orphan.tag)) await createTag(orphan.tag, orphan.sha);
    else if (tagAt(orphan.tag) !== orphan.sha) throw new Error('tag ' + orphan.tag + ' names another commit than the release commit ' + orphan.sha + '; it is never moved');
    await createRelease({ tag: orphan.tag, version: orphan.version, notes: orphan.notes });
    return { action: 'finished', head: orphan.sha, version: orphan.version, tag: orphan.tag };
  }
  for (let attempt = 1; attempt <= MAX_TRIES; attempt++) {
    const head = headOf();
    const next = plan();
    if (next.action !== 'release') { log('nothing to release on ' + head); return { action: 'none', head }; }
    const tag = next.tag;
    refuse(next.version, next.notes);
    try {
      const sha = await commit({ expectedHeadOid: head, headline: 'chore(release): v' + next.version, files: next.files });
      const there = tagAt(tag);
      if (there && there !== sha) throw new Error('tag ' + tag + ' already names ' + there + ', not the release commit ' + sha + '; it is never moved');
      if (!there) await createTag(tag, sha);
      await createRelease({ tag, version: next.version, notes: next.notes });
      return { action: 'release', head, sha, version: next.version, tag, attempt };
    } catch (e) {
      if (!(e instanceof HeadMoved)) throw e;
      log('main moved past ' + head + ' while v' + next.version + ' was planned (attempt ' + attempt + '); planning again');
      await refresh();
    }
  }
  throw new Error('main kept moving: no release was written after ' + MAX_TRIES + ' plans');
}

// The real steps, through git and gh in the checkout.
function real() {
  const root = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
  const run = (cmd, args, input) => { const r = spawnSync(cmd, args, { cwd: root, encoding: 'utf8', input, maxBuffer: 1 << 28 }); return r; };
  const git = (...a) => { const r = run('git', a); if (r.status !== 0) throw new Error('git ' + a.join(' ') + ': ' + r.stderr.trim()); return r.stdout.trim(); };
  const repo = process.env.GITHUB_REPOSITORY, branch = process.env.GITHUB_REF_NAME ?? 'main';
  const gh = (args, input) => run('gh', args, input);
  return {
    headOf: () => git('rev-parse', 'HEAD'),
    plan: () => {
      const r = run(process.execPath, [join(root, 'tools/release/release.mjs'), '--apply']);
      if (r.status !== 0) throw new Error(r.stderr);
      const result = JSON.parse(r.stdout.trim().split('\n').pop());
      if (result.action !== 'release') return { action: 'none' };
      // release.mjs --apply names every file the version commit carries: package.json, the record, the notes and each root plugin manifest it moved.
      const files = result.files ?? ['package.json', 'RELEASES.json', 'RELEASES.notes.json'];
      return { action: 'release', version: result.version, tag: 'v' + result.version, notes: readFileSync(join(root, 'release-notes.md'), 'utf8'), files: files.map((p) => ({ path: p, contents: readFileSync(join(root, p)).toString('base64') })) };
    },
    commit: async ({ expectedHeadOid, headline, files }) => {
      const body = { query: 'mutation($i: CreateCommitOnBranchInput!) { createCommitOnBranch(input: $i) { commit { oid } } }', variables: { i: { branch: { repositoryNameWithOwner: repo, branchName: branch }, expectedHeadOid, message: { headline }, fileChanges: { additions: files } } } };
      const r = gh(['api', 'graphql', '--input', '-', '--jq', '.data.createCommitOnBranch.commit.oid'], JSON.stringify(body));
      if (r.status !== 0) { if (/expected|head.*(match|changed)|fast.?forward|not up to date/i.test(r.stderr + r.stdout)) throw new HeadMoved(r.stderr || r.stdout); throw new Error(r.stderr || r.stdout); }
      return r.stdout.trim();
    },
    refresh: async () => { git('fetch', '--quiet', 'origin', branch); git('checkout', '--quiet', '--detach', 'origin/' + branch); git('checkout', '--quiet', '--', '.'); },
    untagged: () => {
      const m = /^chore\(release\): v(\d+\.\d+\.\d+)$/.exec(git('log', '-1', '--format=%s', 'HEAD'));
      if (!m) return null;
      const tag = 'v' + m[1], sha = git('rev-parse', 'HEAD');
      const have = gh(['api', 'repos/' + repo + '/git/ref/tags/' + tag, '--jq', '.object.sha']);
      const released = gh(['release', 'view', tag, '--repo', repo]).status === 0;
      if (have.status === 0 && released) return null;
      const body = run(process.execPath, [join(root, 'tools/release/release.mjs'), '--notes', m[1]]);
      return { tag, version: m[1], sha, notes: body.stdout };
    },
    tagAt: (tag) => { const r = gh(['api', 'repos/' + repo + '/git/ref/tags/' + tag, '--jq', '.object.sha']); return r.status === 0 ? r.stdout.trim() : null; },
    createTag: async (tag, sha) => { const r = gh(['api', 'repos/' + repo + '/git/refs', '-f', 'ref=refs/tags/' + tag, '-f', 'sha=' + sha]); if (r.status !== 0) throw new Error(r.stderr); },
    createRelease: async ({ tag, version, notes }) => { if (gh(['release', 'view', tag, '--repo', repo]).status === 0) return; const r = gh(['release', 'create', tag, '--repo', repo, '--title', 'v' + version, '--notes-file', '-', '--verify-tag'], notes); if (r.status !== 0) throw new Error(r.stderr); },
  };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const result = await publish({ ...real(), check: (text) => checkBody(text, { surface: 'release' }), log: (m) => console.log(m) });
  if (process.env.GITHUB_OUTPUT) appendFileSync(process.env.GITHUB_OUTPUT, 'action=' + result.action + '\nversion=' + (result.version ?? '') + '\n');
  console.log(JSON.stringify(result));
}
