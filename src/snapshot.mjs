// The snapshot repository S a person's saves go to, created by agenv itself under the product's
// manifest.json > snapshotDefaults: a local checkout at localPath and a GitHub repository named
// repoName (repoNameFallback when GitHub refuses the name) with the configured visibility, under the
// signed-in gh account. A new S selects every tool this machine runs that owns settings files, and
// records nothing the person has not approved: the profile is written, then save previews it.
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { launchCommand, whichAll } from './adapters.mjs';
import { builtinRegistry, inspect } from './inventory.mjs';
import { readProfileFiles } from './profiles/files.mjs';
import { run } from './runtime.mjs';
import { APPLICATION_ROOT } from './commands/context.mjs';
import { writeProfile } from './commands/init.mjs';

export class SnapshotError extends Error {
  constructor(code, message) { super(message); this.code = code; this.exitCode = 5; }
}

const IGNORE = '*.local*\n';

export function snapshotDefaults(home, root = APPLICATION_ROOT) {
  const d = JSON.parse(readFileSync(path.join(root, 'manifest.json'), 'utf8')).snapshotDefaults;
  if (!d?.repoName || !d?.localPath) throw new SnapshotError('no-defaults', 'the product manifest has no snapshotDefaults');
  return { ...d, localPath: path.resolve(d.localPath.replaceAll('{HOME}', home)) };
}

async function tool(name, m) {
  const [exe] = await whichAll(name, { env: m.env, platform: m.platform });
  if (!exe) throw new SnapshotError('missing-' + name, name + ' is not on PATH; ' + (name === 'gh' ? 'install GitHub CLI and sign in with gh auth login' : 'install Git'));
  return exe;
}

async function call(exe, args, m, cwd) {
  const l = await launchCommand(exe, args, { env: m.env, platform: m.platform });
  if (l.ambiguity) throw new SnapshotError('batch-shim', l.ambiguity.detail);
  const r = await run({ executable: l.executable, args: l.args, env: m.env, cwd, timeoutMs: 300_000 });
  return { ok: r.status === 'satisfied', out: r.stdout.text.trim(), err: r.stderr.text.trim(), exit: r.exit, error: r.error };
}

// The existing S, or a new one: profile manifest, git repository and private remote.
export async function ensureSnapshot(m, { create = false } = {}) {
  const d = snapshotDefaults(m.home);
  if (existsSync(path.join(d.localPath, 'manifest.json'))) return { dataRoot: d.localPath, created: false, ...(await remoteOf(d.localPath, m)) };
  if (!create) throw new SnapshotError('no-snapshot', 'no snapshot repository at ' + d.localPath + '; run agenv save --create to make it');
  const git = await tool('git', m);
  const gh = await tool('gh', m);
  const who = await call(gh, ['api', 'user', '--jq', '.login'], m);
  if (!who.ok || !who.out) throw new SnapshotError('gh-auth', 'gh is not signed in; run gh auth login');
  const registry = await builtinRegistry();
  const owned = Object.keys(readProfileFiles()).filter((id) => registry.get(id));
  const inventory = await inspect({ registry, select: owned, ctx: { env: m.env, platform: m.platform, home: m.home } });
  // A tool counts when it runs here at a known version, since a profile pins every tool it names.
  const select = inventory.tools.filter((t) => t.installed && t.route?.version).map((t) => t.id).sort();
  // Detection-only tools still bring their settings files, but only tools agenv can install are
  // pinned as tools, so a load never plans an install no adapter can run.
  writeProfile({ dataRoot: d.localPath, select, inventory, env: m.env, home: m.home, installable: (id) => Boolean(registry.get(id)?.lifecycle) });
  for (const args of [['init', '-q', '-b', 'main'], ['config', 'core.autocrlf', 'false']]) { const r = await call(git, args, m, d.localPath); if (!r.ok) throw new SnapshotError('git-failed', 'git ' + args[0] + ' failed: ' + r.err); }
  // A person keeps local-only records beside the profile (identity.local.json); the same pattern
  // every one of their repositories ignores keeps them out of git.
  writeFileSync(path.join(d.localPath, '.gitignore'), IGNORE);
  const visibility = d.visibility === 'public' ? '--public' : '--private';
  let name = null;
  for (const candidate of [d.repoName, d.repoNameFallback].filter(Boolean)) {
    // A repository already there is reused only while it is empty, as one an interrupted --create
    // left behind; one with history is the person's and is cloned, never overwritten.
    const seen = await call(gh, ['repo', 'view', who.out + '/' + candidate, '--json', 'isEmpty', '--jq', '.isEmpty'], m);
    if (seen.ok && seen.out === 'true') { name = who.out + '/' + candidate; break; }
    if (seen.ok) throw new SnapshotError('exists', who.out + '/' + candidate + ' already holds a snapshot; clone it into ' + d.localPath + ' and save again');
    const r = await call(gh, ['repo', 'create', who.out + '/' + candidate, visibility, '--description', 'agenv environment snapshot'], m, d.localPath);
    if (r.ok) { name = who.out + '/' + candidate; break; }
    if (!/name|invalid|already exists/i.test(r.err)) throw new SnapshotError('gh-failed', 'gh repo create failed: ' + r.err);
  }
  if (!name) throw new SnapshotError('gh-failed', 'GitHub refused both ' + d.repoName + ' and ' + d.repoNameFallback);
  const url = await call(gh, ['repo', 'view', name, '--json', 'sshUrl,url', '--jq', '.url'], m);
  const add = await call(git, ['remote', 'add', 'origin', url.out + '.git'], m, d.localPath);
  if (!add.ok) throw new SnapshotError('git-failed', 'git remote add failed: ' + add.err);
  const v = await call(gh, ['repo', 'view', name, '--json', 'visibility', '--jq', '.visibility'], m);
  return { dataRoot: d.localPath, created: true, selected: select, repository: name, visibility: v.ok ? v.out.toLowerCase() : null };
}

// The remote S pushes to and its visibility, as GitHub reports it.
export async function remoteOf(dir, m) {
  const git = await tool('git', m);
  const url = await call(git, ['remote', 'get-url', 'origin'], m, dir);
  const name = url.out.match(/github\.com[/:]([^/]+\/[^/]+?)(?:\.git)?$/)?.[1] ?? null;
  if (!name) return { repository: null, visibility: null };
  const gh = await tool('gh', m);
  const v = await call(gh, ['repo', 'view', name, '--json', 'visibility', '--jq', '.visibility'], m);
  return { repository: name, visibility: v.ok ? v.out.toLowerCase() : null };
}

// After an approved save: commit what was written and push it to S. Only the written paths, the
// profile manifest and the ignore file (both written by --create before the first save) are
// staged, so a file the person keeps in the checkout untracked never rides along with a save.
export async function publishSnapshot(dir, m, written) {
  const git = await tool('git', m);
  const own = ['manifest.json', ...(existsSync(path.join(dir, '.gitignore')) ? ['.gitignore'] : [])];
  const steps = [['add', '-A', '--', ...new Set([...own, ...written])], ['commit', '-q', '-m', 'chore(snapshot): save this machine', '-m', '- ' + written.length + ' path(s) saved by agenv save after preview approval'], ['push', '-q', '-u', 'origin', 'main']];
  for (const args of steps) {
    const r = await call(git, args, m, dir);
    // A git that crashes or is ended at the deadline prints nothing, so the reason falls back to how it ended.
    if (!r.ok && !(args[0] === 'commit' && /nothing to commit/.test(r.out + r.err))) throw new SnapshotError('git-failed', 'git ' + args[0] + ' failed: ' + ((r.err || r.out).slice(-300) || 'no output, ' + (r.error ?? 'exit ' + r.exit)));
  }
  const head = await call(git, ['rev-parse', 'HEAD'], m, dir);
  return { commit: head.out };
}

