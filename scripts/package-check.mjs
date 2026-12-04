#!/usr/bin/env node
// Checks the package boundary before anything is packed: the payload npm would publish
// must be exactly the tracked files packaging/allowlist.json names, and none of them may
// carry profile data (a configs/ or secrets/ path, a symlink, a home path, a private key,
// a token or a planted canary). npm's own packer decides the payload (npm pack --dry-run),
// so this script never reimplements the files-field rules; it only compares and refuses.
//   node scripts/package-check.mjs [--root <checkout>]
// Exits 0 when clean, 1 with one line per problem, 2 on a usage or tool error.
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, realpathSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';

const HOME_SHAPES = [/[A-Za-z]:(?:\\{1,4}|\/{1,2})Users(?:\\{1,4}|\/{1,2})(?!Public\b|Default\b|All Users\b)[A-Za-z0-9._-]+/, /\/(?:Users|home)\/[A-Za-z0-9._-]+/];
const SECRET_SHAPES = [
  ['private key', /-----BEGIN (?:[A-Z]+ )?PRIVATE KEY(?: BLOCK)?-----/],
  ['GitHub token', /\bgh[pousr]_[A-Za-z0-9]{36,}\b/],
  ['npm token', /\bnpm_[A-Za-z0-9]{36}\b/],
  ['API key', /\bsk-(?:ant-|proj-)?[A-Za-z0-9_-]{20,}\b/],
  ['planted canary', /\bAGENV_CANARY_[A-Z0-9]{8,}\b/],
];
const PRIVATE_NAMES = /(^|\/)(configs|secrets)\/|(^|\/)(\.env(\..*)?|\.npmrc|auth\.json|signing-key\.asc|ownertrust\.txt|id_(rsa|ed25519|ecdsa))$/;
const ALWAYS = /^(package\.json|(README|LICEN[CS]E)(\.[^/]*)?)$/i;

function git(root, args) {
  return execFileSync('git', ['-C', root, '-c', 'core.quotepath=false', ...args], { maxBuffer: 1 << 28 }).toString();
}

export function matchesAllowlist(file, include) {
  return include.some((entry) => (entry.endsWith('/') ? file.startsWith(entry) : file === entry));
}

// The payload as npm computes it, read through npm's own CLI module so no shell resolves it.
function npmPack(root) {
  const candidates = [process.env.npm_execpath, path.join(path.dirname(process.execPath), 'node_modules/npm/bin/npm-cli.js'), path.join(path.dirname(process.execPath), '../lib/node_modules/npm/bin/npm-cli.js')];
  const cli = candidates.find((c) => c && c.endsWith('npm-cli.js') && existsSync(c));
  if (!cli) throw Object.assign(new Error('npm-cli.js not found beside ' + process.execPath), { code: 2 });
  const out = execFileSync(process.execPath, [cli, 'pack', '--dry-run', '--json', '--ignore-scripts'], { cwd: root, maxBuffer: 1 << 28, stdio: ['ignore', 'pipe', 'pipe'] }).toString();
  // npm 10 prints an array of packs, npm 12 an object keyed by package name.
  const parsed = JSON.parse(out);
  const pack = Array.isArray(parsed) ? parsed[0] : Object.values(parsed)[0];
  return pack.files.map((f) => f.path.replaceAll('\\', '/'));
}

// The release tool owns which files carry the version (manifestsWith); a copy of the scripts without tools/ (an installed package) has no release to check.
const releaseTool = new URL('../tools/release/release.mjs', import.meta.url);
const release = existsSync(releaseTool) ? await import(releaseTool.href) : null;
export function pluginVersionDrift(root, version) {
  if (!release) return [];
  const read = (rel) => (existsSync(path.join(root, rel)) ? readFileSync(path.join(root, rel), 'utf8') : null);
  return Object.keys(release.manifestsWith(read, version, git(root, ['ls-files']).split('\n').filter(Boolean))).sort();
}

export function checkPackage(root) {
  const problems = [];
  const allowlist = JSON.parse(readFileSync(path.join(root, 'packaging/allowlist.json'), 'utf8'));
  const pkg = JSON.parse(readFileSync(path.join(root, 'package.json'), 'utf8'));
  const include = allowlist.include;
  if (JSON.stringify(pkg.files ?? null) !== JSON.stringify(include)) problems.push('package.json files differs from packaging/allowlist.json include');
  // The release workflow publishes every version to npm through trusted publishing, so the package must be public and carry provenance.
  if (pkg.private) problems.push('package.json is private, so the release workflow cannot publish it');
  if (pkg.publishConfig?.access !== 'public' || pkg.publishConfig?.provenance !== true) problems.push('package.json publishConfig must publish public with provenance');
  // The product ships one version: every plugin manifest, nested plugin package.json and local marketplace entry reads package.json's, and a file the
  // version commit would still move differs (Codex installed the plugin as 1.18.0 beside package 0.96.5 on 2026-12-04).
  for (const file of pluginVersionDrift(root, pkg.version)) problems.push('plugin version differs from package.json ' + pkg.version + ': ' + file);

  // Every path git ever held, so a profile file committed once and deleted still fails.
  for (const p of new Set(git(root, ['log', '--all', '--format=', '--name-only']).split('\n').filter(Boolean))) {
    if (PRIVATE_NAMES.test(p)) problems.push('history holds a private path: ' + p);
  }

  // npm packs the working tree, so the candidate is what git would commit: the index plus
  // untracked files no ignore rule hides.
  const untracked = git(root, ['ls-files', '--others', '--exclude-standard']).split('\n').filter(Boolean).map((file) => ({ mode: '100644', sha: null, file }));
  const staged = git(root, ['ls-files', '-s']).split('\n').filter(Boolean).map((line) => {
    const [meta, file] = line.split('\t');
    const [mode, sha] = meta.split(' ');
    return { mode, sha, file };
  }).concat(untracked);
  const candidate = staged.filter(({ file }) => matchesAllowlist(file, include) || ALWAYS.test(file));
  const realRoot = realpathSync(root);
  for (const { mode, sha, file } of candidate) {
    if (PRIVATE_NAMES.test(file)) { problems.push('private path in payload: ' + file); continue; }
    const abs = path.join(root, file);
    if (mode === '120000') {
      // The link text is read from git, since a checkout without symlink support writes it as a file.
      const target = path.resolve(path.dirname(path.join(realRoot, file)), git(root, ['cat-file', 'blob', sha]).trim());
      const rel = path.relative(realRoot, target);
      problems.push((rel.startsWith('..') || path.isAbsolute(rel) ? 'symlink escapes the package root: ' : 'symlink in payload: ') + file);
      continue;
    }
    if (!existsSync(abs)) continue;
    const text = readFileSync(abs, 'latin1');
    for (const shape of HOME_SHAPES) if (shape.test(text)) problems.push('home path in payload: ' + file);
    for (const [label, shape] of SECRET_SHAPES) if (shape.test(text)) problems.push(label + ' in payload: ' + file);
  }
  // Packing runs only once nothing above refused, so a rejected payload is never assembled.
  if (problems.length) return problems;

  const packed = new Set(npmPack(root));
  const expected = new Set(candidate.map((c) => c.file));
  for (const f of packed) if (!expected.has(f)) problems.push('packed but not allowlisted: ' + f);
  for (const f of expected) if (!packed.has(f)) problems.push('allowlisted but not packed: ' + f);
  return problems;
}

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const { values } = parseArgs({ options: { root: { type: 'string' } } });
  const root = path.resolve(values.root ?? path.join(path.dirname(fileURLToPath(import.meta.url)), '..'));
  try {
    const problems = checkPackage(root);
    for (const p of problems) console.log(p);
    if (!problems.length) console.log('package boundary ok: ' + root);
    process.exit(problems.length ? 1 : 0);
  } catch (e) {
    console.error(e.message);
    process.exit(2);
  }
}
