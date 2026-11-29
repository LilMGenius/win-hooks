// Finding git and running it: the one owner of both, for every part of the product that needs a git program (sending a commit to another
// machine, listing a repository's ignored files). A caller that wants its own kind of refusal wraps the error findGit throws.
import { whichAll } from './adapters.mjs';
import { run } from './runtime.mjs';

export async function findGit(env = process.env) {
  const [git] = await whichAll('git', { env });
  if (!git) throw new Error('git was not found on PATH.');
  return git;
}

export async function gitIn(git, cwd, args, env = process.env) {
  const r = await run({ executable: git, args, cwd, env, timeoutMs: 120_000 });
  return { ok: r.exit === 0 && !r.error, out: r.stdout.text, err: r.stderr.text };
}
