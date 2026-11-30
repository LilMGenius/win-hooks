#!/usr/bin/env node
// Carries a private skill to a runner without putting a sign-in, key or token on it. The leader packs the skill folder into one bundle
// file whose manifest lists every file with its size and SHA-256, and signs that manifest with ssh-keygen -Y sign. The runner holds only an
// allowed_signers file naming the leader's public key: it checks the signature, then every hash, and unpacks into <skills root>/<name>
// only when all of them pass. Until then nothing is written under the skills root; a refused bundle leaves it as it was.
//   node scripts/skill-bundle.mjs pack <skill folder> --key-file <signing key> [--out <bundle file>]
//   node scripts/skill-bundle.mjs install <bundle file> --allowed-signers <file> [--skills-root <folder>]
import { createHash, randomBytes } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { sshProgram } from '../src/machines/transport.mjs';

// The signature namespace: a signature made for anything else (a commit, a file) does not verify as a skill bundle.
export const NAMESPACE = 'agenv-skill-bundle';
const MAGIC = 'agenv-skill-bundle 1';
const NAME = /^[a-z0-9][a-z0-9._-]{0,63}$/;
// Every path in a bundle is relative and plain: no drive, no backslash, no colon, no control character, no . or .. segment.
const BAD_SEGMENT = /[\\:\u0000-\u001f\u007f]/;

export const defaultSkillsRoot = (home = os.homedir()) => path.join(home, '.agents', 'skills');

export class BundleError extends Error {}

const sha256 = (bytes) => createHash('sha256').update(bytes).digest('hex');

// ssh-keygen sits beside the ssh program the machine commands already use; it is asked for there, not searched for twice.
export async function sshKeygenProgram(env = process.env) {
  const ssh = await sshProgram(env);
  const keygen = path.join(path.dirname(ssh), process.platform === 'win32' ? 'ssh-keygen.exe' : 'ssh-keygen');
  if (!existsSync(keygen)) throw new BundleError('No ssh-keygen was found beside ' + ssh + ', and signing or checking a skill bundle needs it.');
  return keygen;
}

function keygen(program, args, input) {
  const run = spawnSync(program, args, { input, encoding: 'utf8', windowsHide: true });
  if (run.error) throw new BundleError('ssh-keygen could not start (' + (run.error.code ?? run.error.message) + ').');
  return { ok: run.status === 0, out: run.stdout ?? '', err: (run.stderr ?? '').trim() };
}

function checkPath(rel) {
  const parts = rel.split('/');
  if (!rel || rel.startsWith('/') || parts.some((p) => !p || p === '.' || p === '..' || BAD_SEGMENT.test(p))) throw new BundleError('The bundle names a file at ' + JSON.stringify(rel) + ', which is not a plain relative path.');
}

// Folders that are not part of a skill: its own history.
const SKIP = new Set(['.git']);

function walk(root, rel = '') {
  const found = [];
  for (const entry of readdirSync(path.join(root, rel), { withFileTypes: true })) {
    if (SKIP.has(entry.name)) continue;
    const child = rel ? rel + '/' + entry.name : entry.name;
    const stat = lstatSync(path.join(root, child));
    if (stat.isSymbolicLink()) throw new BundleError(child + ' is a link; a bundle carries files only, so copy what it points at into the folder or remove it.');
    if (stat.isDirectory()) found.push(...walk(root, child));
    else if (stat.isFile()) found.push(child);
    else throw new BundleError(child + ' is neither a file nor a folder.');
  }
  return found;
}

export function manifestText(name, files) {
  return [MAGIC, 'name ' + name, ...files.map((f) => 'file ' + f.sha256 + ' ' + f.size + ' ' + f.path)].join('\n') + '\n';
}

function parseManifest(text) {
  const lines = text.split('\n');
  if (lines.pop() !== '' || lines[0] !== MAGIC) throw new BundleError('The bundle manifest is not an agenv skill bundle manifest of version 1.');
  const name = /^name (.+)$/.exec(lines[1] ?? '')?.[1];
  if (!name || !NAME.test(name)) throw new BundleError('The bundle manifest names no usable skill.');
  const files = [];
  const seen = new Set();
  for (const line of lines.slice(2)) {
    const m = /^file ([0-9a-f]{64}) (0|[1-9][0-9]{0,11}) (.+)$/.exec(line);
    if (!m) throw new BundleError('The bundle manifest has a line that is not a file entry: ' + JSON.stringify(line.slice(0, 120)));
    checkPath(m[3]);
    // Folded case catches two names one file system would write to the same file.
    const key = m[3].toLowerCase();
    if (seen.has(key)) throw new BundleError('The bundle names ' + m[3] + ' twice.');
    seen.add(key);
    files.push({ sha256: m[1], size: Number(m[2]), path: m[3] });
  }
  if (!files.length) throw new BundleError('The bundle manifest lists no files.');
  for (const f of files) {
    const parts = f.path.toLowerCase().split('/');
    for (let i = 1; i < parts.length; i++) if (seen.has(parts.slice(0, i).join('/'))) throw new BundleError('The bundle names ' + parts.slice(0, i).join('/') + ' as a file and as a folder.');
  }
  return { name, files };
}

function encodeBundle(manifest, signature, payload) {
  const head = MAGIC + '\nmanifest ' + manifest.length + '\nsignature ' + signature.length + '\n\n';
  return Buffer.concat([Buffer.from(head, 'utf8'), manifest, signature, payload]);
}

function decodeBundle(bytes) {
  const end = bytes.indexOf('\n\n');
  const head = end > 0 && end < 256 ? bytes.subarray(0, end).toString('utf8') : '';
  const m = /^agenv-skill-bundle 1\nmanifest ([1-9][0-9]{0,8})\nsignature ([1-9][0-9]{0,5})$/.exec(head);
  if (!m) throw new BundleError('The file is not an agenv skill bundle of version 1.');
  const start = end + 2;
  const manifestEnd = start + Number(m[1]);
  const signatureEnd = manifestEnd + Number(m[2]);
  if (signatureEnd > bytes.length) throw new BundleError('The bundle is shorter than its header says; it was cut off.');
  return { manifest: bytes.subarray(start, manifestEnd), signature: bytes.subarray(manifestEnd, signatureEnd), payload: bytes.subarray(signatureEnd) };
}

// Packs and signs one skill folder. The key file is the leader's private key, or its public half when an agent holds the private one.
export function packSkill({ skillDir, keyFile, out, keygen: program }) {
  const dir = path.resolve(skillDir);
  const name = path.basename(dir);
  if (!NAME.test(name)) throw new BundleError('The skill folder name ' + name + ' is not a skill name (lower-case letters, digits, dot, dash, underscore).');
  if (!existsSync(path.join(dir, 'SKILL.md'))) throw new BundleError(dir + ' holds no SKILL.md, so it is not a skill folder.');
  const files = walk(dir).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0)).map((rel) => {
    checkPath(rel);
    const bytes = readFileSync(path.join(dir, rel));
    return { path: rel, size: bytes.length, sha256: sha256(bytes), bytes };
  });
  const manifest = Buffer.from(manifestText(name, files), 'utf8');
  parseManifest(manifest.toString('utf8'));
  const work = mkdtempSync(path.join(os.tmpdir(), 'agenv-skill-bundle-'));
  let signature;
  try {
    const file = path.join(work, 'manifest');
    writeFileSync(file, manifest);
    const signed = keygen(program, ['-Y', 'sign', '-f', path.resolve(keyFile), '-n', NAMESPACE, file]);
    if (!signed.ok || !existsSync(file + '.sig')) throw new BundleError('ssh-keygen did not sign the manifest' + (signed.err ? ': ' + signed.err : '.'));
    signature = readFileSync(file + '.sig');
  } finally { rmSync(work, { recursive: true, force: true }); }
  const target = path.resolve(out ?? name + '.agenv-skill');
  writeFileSync(target, encodeBundle(manifest, signature, Buffer.concat(files.map((f) => f.bytes))));
  return { name, out: target, files: files.map(({ bytes, ...f }) => f) };
}

// The allowed_signers file of a runner holds the leader's key and nothing else: a second key would let a second signer install skills.
function signerOf(allowedSigners) {
  let text;
  try { text = readFileSync(allowedSigners, 'utf8'); } catch (e) { throw new BundleError('The allowed signers file ' + allowedSigners + ' could not be read (' + (e.code ?? e.message) + ').'); }
  const keys = text.split(/\r?\n/).map((l) => l.trim()).filter((l) => l && !l.startsWith('#'));
  if (keys.length !== 1) throw new BundleError('The allowed signers file ' + allowedSigners + ' holds ' + keys.length + ' keys; it must hold the leader\'s public key alone.');
  return keys[0].split(/\s+/)[0];
}

// Checks the signature and every hash in memory. Returns the files to write; throws with the reason when anything fails.
export function verifyBundle({ bundle, allowedSigners, keygen: program }) {
  const principal = signerOf(path.resolve(allowedSigners));
  let bytes;
  try { bytes = readFileSync(path.resolve(bundle)); } catch (e) { throw new BundleError('The bundle ' + bundle + ' could not be read (' + (e.code ?? e.message) + ').'); }
  const { manifest, signature, payload } = decodeBundle(bytes);
  const work = mkdtempSync(path.join(os.tmpdir(), 'agenv-skill-bundle-'));
  try {
    const sig = path.join(work, 'manifest.sig');
    writeFileSync(sig, signature);
    const checked = keygen(program, ['-Y', 'verify', '-f', path.resolve(allowedSigners), '-I', principal, '-n', NAMESPACE, '-s', sig], manifest);
    if (!checked.ok) throw new BundleError('The bundle signature does not verify against ' + allowedSigners + (checked.err ? ' (' + checked.err + ')' : '') + '; nothing was installed.');
  } finally { rmSync(work, { recursive: true, force: true }); }
  const { name, files } = parseManifest(manifest.toString('utf8'));
  const total = files.reduce((n, f) => n + f.size, 0);
  if (total !== payload.length) throw new BundleError('The bundle carries ' + payload.length + ' bytes of files where its signed manifest lists ' + total + '; nothing was installed.');
  let at = 0;
  const out = files.map((f) => {
    const slice = payload.subarray(at, (at += f.size));
    if (sha256(slice) !== f.sha256) throw new BundleError(f.path + ' in the bundle does not match the hash its signed manifest gives; nothing was installed.');
    return { ...f, bytes: slice };
  });
  return { name, principal, files: out };
}

// Verifies, then writes the skill into a staging folder beside its place, checks what landed, and only then swaps it in.
export function installBundle({ bundle, allowedSigners, skillsRoot = defaultSkillsRoot(), keygen: program }) {
  const { name, principal, files } = verifyBundle({ bundle, allowedSigners, keygen: program });
  const root = path.resolve(skillsRoot);
  const target = path.join(root, name);
  if (existsSync(target) && lstatSync(target).isSymbolicLink()) throw new BundleError(target + ' is a link to a checkout; remove the link first if the bundle should replace it. Nothing was installed.');
  mkdirSync(root, { recursive: true });
  const tag = '.agenv-skill-bundle-' + randomBytes(4).toString('hex') + '-';
  const staging = path.join(root, tag + 'new-' + name);
  const replaced = existsSync(target);
  try {
    for (const f of files) {
      const file = path.join(staging, ...f.path.split('/'));
      mkdirSync(path.dirname(file), { recursive: true });
      writeFileSync(file, f.bytes, { flag: 'wx' });
    }
    for (const f of files) if (sha256(readFileSync(path.join(staging, ...f.path.split('/')))) !== f.sha256) throw new BundleError(f.path + ' did not read back as written; nothing was installed.');
    const old = replaced ? path.join(root, tag + 'old-' + name) : null;
    if (old) renameSync(target, old);
    try { renameSync(staging, target); } catch (e) { if (old) renameSync(old, target); throw e; }
    if (old) rmSync(old, { recursive: true, force: true });
  } finally { rmSync(staging, { recursive: true, force: true }); }
  return { name, principal, target, replaced, files: files.map(({ bytes, ...f }) => f) };
}

export const USAGE = [
  'usage: node scripts/skill-bundle.mjs pack <skill folder> --key-file <signing key> [--out <bundle file>]',
  '       node scripts/skill-bundle.mjs install <bundle file> --allowed-signers <file> [--skills-root <folder>]',
].join('\n');

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  let parsed;
  try { parsed = parseArgs({ args: process.argv.slice(2), allowPositionals: true, options: { 'key-file': { type: 'string' }, out: { type: 'string' }, 'allowed-signers': { type: 'string' }, 'skills-root': { type: 'string' } } }); }
  catch (e) { console.error(e.message + '\n' + USAGE); process.exit(2); }
  const { values, positionals: [verb, input, ...extra] } = parsed;
  const needs = verb === 'pack' ? 'key-file' : 'allowed-signers';
  if (!['pack', 'install'].includes(verb) || !input || extra.length || !values[needs]) { console.error(USAGE); process.exit(2); }
  try {
    const program = await sshKeygenProgram();
    if (verb === 'pack') {
      const done = packSkill({ skillDir: input, keyFile: values['key-file'], out: values.out, keygen: program });
      console.log('Packed ' + done.name + ' (' + done.files.length + ' files) into ' + done.out + ', signed for ' + NAMESPACE + '.');
    } else {
      const done = installBundle({ bundle: input, allowedSigners: values['allowed-signers'], skillsRoot: values['skills-root'], keygen: program });
      console.log('Installed ' + done.name + ' (' + done.files.length + ' files, signed by ' + done.principal + ') into ' + done.target + '.');
    }
  } catch (e) {
    if (!(e instanceof BundleError)) throw e;
    console.error(e.message);
    process.exit(1);
  }
}
