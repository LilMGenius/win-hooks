// Finds git repositories under the roots a person names and lists the ignored files in them that belong to a chosen class, leaving out
// what must not be copied: dependency and build output, anything shaped like a secret by name or by text, files that are not text and
// files larger than MAX_BYTES. Nothing is read from a place the person did not name, and nothing is written.
import { closeSync, openSync, readdirSync, readFileSync, readSync, statSync } from 'node:fs';
import path from 'node:path';
import { whichAll } from '../adapters.mjs';
import { looksSecret, secretNamed } from '../redact.mjs';
import { run } from '../runtime.mjs';
import { classOf } from './classes.mjs';

// Chosen, not measured: a ledger, an evidence note or a memo is text far below this size, and a text file above it is almost always a dump.
export const MAX_BYTES = 2 * 1024 * 1024;
// How deep under a root a repository is looked for (a root, a group of projects, a project, and one level more).
const MAX_DEPTH = 4;
const DEPENDENCY_OR_BUILD = new Set(['node_modules', 'dist', 'build', 'out', 'target', '.next', '.nuxt', '.cache', '.venv', 'venv', '__pycache__', 'coverage', '.gradle', '.git']);

const posix = (p) => p.split(path.sep).join('/');

function findRepos(root, depth, out) {
  let entries;
  try { entries = readdirSync(root, { withFileTypes: true }); } catch { return; }
  if (entries.some((e) => e.name === '.git')) out.push(root);
  if (depth >= MAX_DEPTH) return;
  for (const e of entries) if (e.isDirectory() && !DEPENDENCY_OR_BUILD.has(e.name)) findRepos(path.join(root, e.name), depth + 1, out);
}

// Every file under a collapsed ignored folder, so a class inside an ignored folder is still seen.
function expand(repo, folder, out) {
  for (const e of readdirSync(path.join(repo, folder), { withFileTypes: true })) {
    const rel = folder + '/' + e.name;
    if (e.isDirectory()) { if (!DEPENDENCY_OR_BUILD.has(e.name)) expand(repo, rel, out); } else out.push(rel);
  }
}

async function ignoredIn(git, repo) {
  const r = await run({ executable: git, args: ['-C', repo, 'ls-files', '--others', '--ignored', '--exclude-standard', '--directory', '-z'], timeoutMs: 120_000, maxOutputBytes: 64 << 20 });
  if (r.exit !== 0) return [];
  const files = [];
  for (const name of r.stdout.text.split('\0').filter(Boolean)) {
    if (!name.endsWith('/')) { files.push(name); continue; }
    if (name.slice(0, -1).split('/').some((s) => DEPENDENCY_OR_BUILD.has(s))) { files.push(name); continue; }
    try { expand(repo, name.slice(0, -1), files); } catch { /* a folder that vanished while listing has nothing to keep */ }
  }
  return files;
}

function firstBlockHasNul(file) {
  const fd = openSync(file, 'r');
  try {
    const block = Buffer.alloc(8192);
    return block.subarray(0, readSync(fd, block, 0, block.length, 0)).includes(0);
  } finally { closeSync(fd); }
}

// repo is the repository's path from its root ('_root' for the root itself); file is the path inside it.
export async function scanRoots({ roots, classes, env = process.env }) {
  const [git] = await whichAll('git', { env });
  if (!git) throw new Error('git was not found on this machine, and finding ignored files needs it.');
  const files = [];
  const repos = [];
  const left = { dependencyOrBuild: 0, secretShaped: 0, notText: 0, tooLarge: 0 };
  for (const root of roots) {
    const found = [];
    findRepos(root, 0, found);
    for (const repo of found) {
      const id = posix(path.relative(root, repo)) || '_root';
      if (repos.includes(id)) throw new Error('Roots ' + roots.join(' and ') + ' both hold ' + id + '; name roots whose repositories have distinct paths.');
      repos.push(id);
      for (const file of await ignoredIn(git, repo)) {
        const bare = file.replace(/\/$/, '');
        if (bare.split('/').some((s) => DEPENDENCY_OR_BUILD.has(s))) { left.dependencyOrBuild++; continue; }
        const className = classOf(file, classes);
        if (!className) continue;
        if (secretNamed(file)) { left.secretShaped++; continue; }
        const abs = path.join(repo, file);
        let stat;
        try { stat = statSync(abs); } catch { continue; }
        if (!stat.isFile()) continue;
        if (stat.size > MAX_BYTES) { left.tooLarge++; continue; }
        // A file that is not text is told by its first block, so a folder of screenshots is not read whole.
        if (firstBlockHasNul(abs)) { left.notText++; continue; }
        const bytes = readFileSync(abs);
        if (looksSecret(bytes.toString('utf8'))) { left.secretShaped++; continue; }
        files.push({ repo: id, file, class: className, bytes: bytes.length, content: bytes });
      }
    }
  }
  return { files: files.sort((a, b) => (a.repo + '/' + a.file).localeCompare(b.repo + '/' + b.file)), repos: repos.sort(), left };
}
