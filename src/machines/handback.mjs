// Taking a write session's commits home. A session on another machine commits on a branch of its own clone and reports the full commit
// id it ended on; this module fetches that branch into a ref of its own here, refuses it when the branch has moved past that id, and
// changes nothing else: no checkout, no merge, no signature. Reading, signing and merging stay with the person. Reaching the machine
// is the transport's job (transport.mjs), running git is git.mjs's.
import { findGit, gitIn } from '../git.mjs';
import { sshProgram } from './transport.mjs';

export const FULL_SHA = /^[0-9a-f]{40}$/;
const BRANCH = /^[A-Za-z0-9][A-Za-z0-9._/-]{0,79}$/;

// Where a handed-back commit is kept: one ref per commit, so two sessions never meet in one name.
export const handbackRef = (sha) => 'refs/agenv/handback/' + sha.slice(0, 12);

// A session keeps a STATUS.md whose last line ends it: DONE <name> <commit> or BLOCKED <name> <reason>. Anything else is still open.
export function sessionState(text) {
  const last = String(text ?? '').split(/\r?\n/).map((l) => l.trim()).filter(Boolean).pop() ?? '';
  const done = /^DONE\b/.exec(last);
  if (!done && !/^BLOCKED\b/.test(last)) return { state: 'open', line: last };
  return { state: done ? 'done' : 'blocked', line: last, tip: last.split(/\s+/).find((w) => FULL_SHA.test(w)) ?? null };
}

export class HandbackRefusal extends Error {
  constructor(message, exitCode) { super(message); this.exitCode = exitCode; }
}

// source: the session's clone, a folder here (host local) or a folder on the machine named by an ssh host.
export async function fetchHandback({ repo, host, from, branch, sha, env = process.env }) {
  if (!FULL_SHA.test(sha ?? '')) throw new HandbackRefusal('--sha takes the full 40-character commit id the session reported, not a short id or a name.', 2);
  if (!BRANCH.test(branch ?? '') || branch.includes('..')) throw new HandbackRefusal('--branch takes the session\'s branch name, such as work/unit-1.', 2);
  const git = await findGit(env);
  const gitEnv = { ...env };
  let source = from;
  if (host !== 'local') {
    gitEnv.GIT_SSH_COMMAND = '"' + (await sshProgram(env)).replaceAll('\\', '/') + '" -o BatchMode=yes';
    source = host + ':' + from.replaceAll('\\', '/');
  }
  const ref = handbackRef(sha);
  const got = await gitIn(git, repo, ['fetch', '--quiet', '--no-tags', '--upload-pack=git upload-pack', source, '+refs/heads/' + branch + ':' + ref], gitEnv);
  if (!got.ok) throw new HandbackRefusal('The branch ' + branch + ' could not be fetched from ' + (host === 'local' ? from : host) + ': ' + got.err.trim().split(/\r?\n/).pop(), 1);
  const tip = (await gitIn(git, repo, ['rev-parse', '--verify', ref], gitEnv)).out.trim();
  if (tip !== sha) {
    await gitIn(git, repo, ['update-ref', '-d', ref], gitEnv);
    throw new HandbackRefusal('The branch ' + branch + ' has moved: it is at ' + tip.slice(0, 12) + ', not at the ' + sha.slice(0, 12) + ' the session reported, so nothing was kept.', 1);
  }
  const count = Number((await gitIn(git, repo, ['rev-list', '--count', ref, '--not', 'HEAD'], gitEnv)).out.trim()) || 0;
  return { ref, sha, count };
}
