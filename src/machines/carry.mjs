// Each pass carries commits that a runner session has not pushed. Read its work checkout and its other session clones over SSH,
// fetch each head into the matching workspace checkout, and push to refs/rescue/<session> when no origin branch holds it.
// Branches are never created, moved or deleted: a rescue that pushed branches once started a CI run per branch and held up a deploy.
import { existsSync } from 'node:fs';
import path from 'node:path';
import { gitIn } from '../git.mjs';
import { run } from '../runtime.mjs';
import { findSsh } from './transport.mjs';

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

// Runs on the runner (or here for a local source). Like session-defrag, look one or two levels below the session, outside
// the launcher's folders, and stop at the root of each clone rather than looking through its tree.
async function sessionClones(folder, git, remote) {
  const { readdirSync } = await import('node:fs');
  const { join } = await import('node:path');
  const { execFileSync } = await import('node:child_process');
  const launcher = new Set(['work', 'out', 'config', 'tmp', 'inputs']);
  const found = [];
  function walk(dir, prefix = '') {
    const entries = readdirSync(dir, { withFileTypes: true });
    if (prefix && entries.some((e) => e.name === '.git' && (e.isDirectory() || e.isFile()))) {
      let origin = '';
      try {
        origin = execFileSync(git, ['-C', dir, 'remote', 'get-url', remote], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 5000 }).trim();
      } catch {}
      found.push({ folder: prefix, origin });
      return;
    }
    for (const entry of entries) {
      if (!entry.isDirectory() || entry.name === '.git' || (!prefix && launcher.has(entry.name.toLowerCase()))) continue;
      if (!prefix || !prefix.includes('/')) walk(join(dir, entry.name), prefix ? prefix + '/' + entry.name : entry.name);
    }
  }
  walk(folder);
  return found.sort((a, b) => a.folder < b.folder ? -1 : 1);
}

async function otherClones({ git, env, sourceEnv, source, remote }) {
  const sshPath = !path.isAbsolute(source) && /^([^:/\\]+):(.+)$/.exec(source);
  const folder = sshPath ? path.posix.dirname(sshPath[2].replaceAll('\\', '/')) : path.dirname(source);
  const node = ['--input-type=module', '-'];
  const args = sshPath ? ['-T', '-o', 'BatchMode=yes', '-o', 'ConnectTimeout=15', '--', sshPath[1], 'node ' + node.join(' ')] : node;
  const executable = sshPath ? await findSsh(git, sourceEnv) : process.execPath;
  if (!executable) throw new Error('SSH was not found');
  const input = 'process.stdout.write(JSON.stringify(await (' + sessionClones.toString() + ')(...'
    + JSON.stringify([folder, sshPath ? 'git' : git, remote]) + ')));';
  const r = await run({ executable, args, input, env, timeoutMs: 60_000 });
  if (r.exit !== 0 || r.error) throw new Error('session clone scan failed (exit ' + r.exit + ')');
  return JSON.parse(r.stdout.text).map((clone) => ({ ...clone, source: sshPath ? sshPath[1] + ':' + folder + '/' + clone.folder : path.join(folder, clone.folder) }));
}

// A clone can use HTTPS or SSH for the same repository. Its URL identifies a leader checkout; it is never a push destination.
function originKey(origin) {
  const url = origin.replaceAll('\\', '/').replace(/\/+$/, '').replace(/\.git$/, '');
  const network = /^(?:https?|ssh):\/\/(?:[^@/]+@)?([^/]+)\/(.+)$/.exec(url) ?? /^[^@/]+@([^:/]+):(.+)$/.exec(url);
  return network ? network[1].toLowerCase() + '/' + network[2] : url;
}

// Preserve the queue's result for work; each other clone of a different repository has its own rescue ref in that repository.
export async function carrySession(opts) {
  const { git, env = process.env, sourceEnv = env, repoDir, source, name, remote = 'origin' } = opts;
  if (!/^[a-z0-9][a-z0-9-]{0,47}$/.test(name ?? '')) return { ok: false, sha: null, error: 'a session name is lowercase letters, digits and dashes, got ' + name };
  const work = await carryCheckout(opts);
  const errors = work.ok ? [] : [work.error];
  let clones;
  try { clones = await otherClones({ git, env, sourceEnv, source, remote }); }
  catch { return work.ok ? { ok: false, sha: work.sha, error: 'could not list the other session clones' } : work; }
  const used = new Set([path.basename(repoDir).toLowerCase()]);
  for (const clone of clones) {
    const key = originKey(clone.origin), repo = path.posix.basename(key);
    const dir = path.join(repoDir, '..', repo);
    if (!/^[A-Za-z0-9_-][A-Za-z0-9._-]*$/.test(repo) || !existsSync(path.join(dir, '.git'))) {
      errors.push(clone.folder + ': no matching workspace checkout');
      continue;
    }
    const local = await gitIn(git, dir, ['remote', 'get-url', remote], env);
    if (!local.ok || originKey(local.out.trim()) !== key) {
      errors.push(clone.folder + ': workspace origin does not match');
      continue;
    }
    if (used.has(repo.toLowerCase())) {
      errors.push(clone.folder + ': another session clone already owns this repository’s rescue ref');
      continue;
    }
    used.add(repo.toLowerCase());
    const result = await carryCheckout({ ...opts, source: clone.source, repoDir: dir, last: null, checkRescue: true,
      fetchOrigin: () => gitIn(git, dir, [...QUIET, 'fetch', '--quiet', '--no-tags', '--no-write-fetch-head', remote], { ...env, ...NO_PROMPT }) });
    if (!result.ok) errors.push(clone.folder + ': ' + result.error);
  }
  return errors.length ? { ok: false, sha: work.sha, error: errors.join('; ') } : work;
}

// A head already held by an origin branch needs no rescue ref. The queue caches work's last result, but a second checkout
// has no entry in that state; check its remote rescue ref before pushing.
async function carryCheckout({ git, env = process.env, sourceEnv = env, repoDir, source, name, last = null, remote = 'origin', fetchOrigin = async () => {}, checkRescue = false }) {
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
  if (checkRescue) {
    const held = await gitIn(git, repoDir, ['ls-remote', '--refs', remote, rescueRef(name)], { ...env, ...NO_PROMPT });
    if (held.ok && held.out.trim() === sha + '\t' + rescueRef(name)) return { ok: true, sha, to: rescueRef(name), unchanged: true };
  }
  const count = Number((await gitIn(git, repoDir, ['rev-list', '--count', sha, '--not', '--remotes=' + remote], env)).out.trim()) || 0;
  // Force: a session that rewrote its commits moves the ref with it. The person's pre-push hook runs, so a check it makes still holds.
  const push = await gitIn(git, repoDir, ['push', '--quiet', '--force', remote, sha + ':' + rescueRef(name)], { ...env, ...NO_PROMPT });
  if (!push.ok) return { ok: false, sha, error: 'the push to ' + rescueRef(name) + ' on ' + remote + ' failed: ' + lastLine(push.err) };
  return { ok: true, sha, to: rescueRef(name), carried: true, count };
}
