// Carrying a runner session's commits to the leader remote the moment they exist. A runner holds no sign-in, so its commits stay in the
// session's work checkout there; on 2026-12-02 a DONE session's nine commits sat only on its runner for two hours, and a session its time
// limit cut ended with its commits unpushed. Each pass, this machine reads the head of a session's work checkout over the SSH path a fetch
// line already uses, fetches it into a ref of its own here, and pushes it to refs/rescue/<session> on the repository's remote when no
// origin branch holds it. No workflow watches refs/rescue, so a carry starts no CI run: a rescue that pushed such commits as branches
// started one run per branch and held up a production deploy. Branches are never created, moved or deleted. Running git is git.mjs's.
import { gitIn } from '../git.mjs';

export const rescueRef = (name) => 'refs/rescue/' + name;
// Where this machine keeps a session's fetched head, so the commits stay readable here beside the carried ref.
export const carryRef = (name) => 'refs/agenv/carry/' + name;
// A session's work checkout on its runner, under the runner folder the fleet settings name.
export const sessionWork = (root, name) => root + '/sessions/' + name + '/work';

const lastLine = (s) => String(s ?? '').trim().split(/\r?\n/).filter(Boolean).pop() ?? '';
// Never wait on a sign-in: a push this machine cannot make fails at once and the pass goes on.
const NO_PROMPT = { GIT_TERMINAL_PROMPT: '0', GCM_INTERACTIVE: 'never' };
// Carries of several sessions run at once in one checkout, so none writes FETCH_HEAD or starts a background gc.
const QUIET = ['-c', 'gc.auto=0', '-c', 'maintenance.auto=false'];

// One session's carry. source is the work checkout as git reaches it (host:<path> over ssh, with sourceEnv naming the ssh program, or a
// folder); repoDir is this machine's checkout of the repository, whose remote (origin) is the repository's GitHub remote. last is what the
// state recorded for the session ({ sha, to }): a head that has not moved since is not fetched or pushed again. fetchOrigin brings the
// origin refs up to date once a pass. Returns { ok, sha, to, carried, count, unchanged } or { ok: false, sha, error }; to is
// refs/rescue/<name> when this carry or an earlier one pushed the head, else the origin branch that holds it.
export async function carrySession({ git, env = process.env, sourceEnv = env, repoDir, source, name, last = null, remote = 'origin', fetchOrigin = async () => {} }) {
  if (!/^[a-z0-9][a-z0-9-]{0,47}$/.test(name ?? '')) return { ok: false, sha: null, error: 'a session name is lowercase letters, digits and dashes, got ' + name };
  const pack = '--upload-pack=git upload-pack';
  const head = await gitIn(git, repoDir, ['ls-remote', pack, source, 'HEAD'], { ...sourceEnv, ...NO_PROMPT });
  const seen = (head.out.match(/^([0-9a-f]{40})\s+HEAD$/m) ?? [])[1];
  if (!head.ok || !seen) return { ok: false, sha: null, error: 'the head of ' + source + ' could not be read: ' + (lastLine(head.err) || 'no HEAD') };
  if (last?.to && last.sha === seen) return { ok: true, sha: seen, to: last.to, unchanged: true };
  const got = await gitIn(git, repoDir, [...QUIET, 'fetch', '--quiet', '--no-tags', '--no-write-fetch-head', pack, source, '+HEAD:' + carryRef(name)], { ...sourceEnv, ...NO_PROMPT });
  if (!got.ok) return { ok: false, sha: seen, error: 'the head of ' + source + ' could not be fetched: ' + lastLine(got.err) };
  // The head as fetched, since the session may have committed between the read and the fetch.
  const sha = (await gitIn(git, repoDir, ['rev-parse', '--verify', carryRef(name) + '^{commit}'], env)).out.trim();
  await fetchOrigin();
  const own = 'refs/remotes/' + remote + '/';
  const holders = (await gitIn(git, repoDir, ['for-each-ref', '--contains', sha, '--format=%(refname)', own], env)).out.split(/\r?\n/).map((r) => r.trim()).filter((r) => r && r !== own + 'HEAD');
  if (holders.length) return { ok: true, sha, to: holders[0].slice('refs/remotes/'.length) };
  const count = Number((await gitIn(git, repoDir, ['rev-list', '--count', sha, '--not', '--remotes=' + remote], env)).out.trim()) || 0;
  // Force: a session that rewrote its commits moves the ref with it. The person's pre-push hook runs, so a check it makes still holds.
  const push = await gitIn(git, repoDir, ['push', '--quiet', '--force', remote, sha + ':' + rescueRef(name)], { ...env, ...NO_PROMPT });
  if (!push.ok) return { ok: false, sha, error: 'the push to ' + rescueRef(name) + ' on ' + remote + ' failed: ' + lastLine(push.err) };
  return { ok: true, sha, to: rescueRef(name), carried: true, count };
}
