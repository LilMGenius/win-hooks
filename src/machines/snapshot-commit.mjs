// The commit a run sends to the machine that takes the work. A clean worktree sends its HEAD. One with uncommitted changes
// (tracked edits and the untracked files git does not ignore) sends a snapshot commit built in a temporary index and a temporary
// object folder, so the worktree, its index, its refs and its object store stay exactly as they were. A changed file that looks
// like a credential stops the run before anything is sent, because the machine taking the work holds no secret.
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { whichAll } from '../adapters.mjs';
import { looksSecret, secretNamed } from '../redact.mjs';
import { run } from '../runtime.mjs';

// A refusal ends the run with exit 2 and says what to do next; it never starts a half-sent run.
export class RunRefusal extends Error {
  constructor(message) {
    super(message);
    this.exitCode = 2;
  }
}

// A snapshot only ever goes to the runner, so it carries no signature and never wakes a signing key.
const SNAPSHOT_IDENT = { GIT_AUTHOR_NAME: 'agenv-run', GIT_AUTHOR_EMAIL: 'agenv-run@runner.invalid', GIT_COMMITTER_NAME: 'agenv-run', GIT_COMMITTER_EMAIL: 'agenv-run@runner.invalid' };
// A changed file is read up to this size when looking for a key or token in its text.
const SCAN_BYTES = 4 * 1024 * 1024;

export async function findGit(env = process.env) {
  const [git] = await whichAll('git', { env });
  if (!git) throw new RunRefusal('git was not found on PATH, and agenv run needs it to send your commit.');
  return git;
}

export async function gitIn(git, cwd, args, env = process.env) {
  const r = await run({ executable: git, args, cwd, env, timeoutMs: 120_000 });
  return { ok: r.exit === 0 && !r.error, out: r.stdout.text, err: r.stderr.text };
}

// A porcelain -z listing is NUL separated; a rename or copy carries its old path in the field after it.
export function porcelainPaths(listing) {
  const parts = listing.split('\0');
  const paths = [];
  for (let i = 0; i < parts.length; i++) {
    const entry = parts[i];
    if (entry.length < 4) continue;
    paths.push(entry.slice(3));
    if (entry[0] === 'R' || entry[0] === 'C') i++;
  }
  return paths;
}

function secretPaths(root, paths) {
  return paths.filter((p) => {
    if (secretNamed(p)) return true;
    const file = path.join(root, p);
    if (!existsSync(file) || !statSync(file).isFile()) return false;
    return looksSecret(readFileSync(file).subarray(0, SCAN_BYTES).toString('latin1'));
  });
}

async function buildSnapshot({ git, root, head, gitEnv, scratch, env }) {
  const status = await gitIn(git, root, ['status', '--porcelain=v1', '-z', '--untracked-files=all'], env);
  if (!status.ok) throw new RunRefusal('git status failed in ' + root + ': ' + status.err.trim());
  const paths = porcelainPaths(status.out);
  if (!paths.length) return { commit: head, paths };
  const secret = secretPaths(root, paths);
  if (secret.length) throw new RunRefusal('Nothing was sent: these uncommitted files look like secrets (' + secret.join(', ') + '). Commit them if they are meant to ship, otherwise ignore or move them, then run again.');
  const index = path.resolve(root, (await gitIn(git, root, ['rev-parse', '--git-path', 'index'], env)).out.trim());
  const tmpIndex = path.join(scratch, 'index');
  // A copy of the real index keeps git's file stat cache, so only changed files are hashed again.
  if (existsSync(index)) copyFileSync(index, tmpIndex);
  const indexEnv = { ...gitEnv, GIT_INDEX_FILE: tmpIndex };
  const add = await gitIn(git, root, ['add', '-A'], indexEnv);
  if (!add.ok) throw new RunRefusal('git add into a temporary index failed: ' + add.err.trim());
  const tree = (await gitIn(git, root, ['write-tree'], indexEnv)).out.trim();
  const made = await gitIn(git, root, ['commit-tree', tree, '-p', head, '--no-gpg-sign', '-m', 'agenv run snapshot of uncommitted changes'], { ...gitEnv, ...SNAPSHOT_IDENT });
  if (!made.ok) throw new RunRefusal('git commit-tree failed: ' + made.err.trim());
  return { commit: made.out.trim(), paths };
}

// Calls send with the commit to send while the temporary object folder it may live in still exists.
export async function withSendableCommit({ worktree, commit, env = process.env }, send) {
  const git = await findGit(env);
  const top = await gitIn(git, worktree, ['rev-parse', '--show-toplevel'], env);
  if (!top.ok) throw new RunRefusal(worktree + ' is not a git worktree: ' + top.err.trim());
  const root = path.resolve(top.out.trim());
  const head = (await gitIn(git, root, ['rev-parse', 'HEAD'], env)).out.trim();
  const objects = path.resolve(root, (await gitIn(git, root, ['rev-parse', '--git-path', 'objects'], env)).out.trim());
  const scratch = mkdtempSync(path.join(os.tmpdir(), 'agenv-run-'));
  mkdirSync(path.join(scratch, 'objects'));
  const gitEnv = { ...env, GIT_OBJECT_DIRECTORY: path.join(scratch, 'objects'), GIT_ALTERNATE_OBJECT_DIRECTORIES: objects };
  try {
    let sendable;
    if (commit) {
      const named = await gitIn(git, root, ['rev-parse', '--verify', '--quiet', commit + '^{commit}'], env);
      if (!named.ok) throw new RunRefusal(commit + ' is not a commit of the repository behind ' + root);
      sendable = { commit: named.out.trim(), paths: [] };
    } else {
      sendable = await buildSnapshot({ git, root, head, gitEnv, scratch, env });
    }
    return await send({ ...sendable, root, head, git, gitEnv });
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}
