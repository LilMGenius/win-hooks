#!/usr/bin/env node
// Read an installed bundle using Codex's plugin-bundle-v1 byte format.
// https://github.com/openai/codex/blob/rust-v0.172.0/codex-rs/hooks/src/engine/plugin_fingerprint.rs
import { createHash } from 'node:crypto';
import { closeSync, openSync, readSync, readdirSync, lstatSync } from 'node:fs';
import { basename, join, relative, resolve } from 'node:path';
import { performance } from 'node:perf_hooks';

function lengthBytes(length) {
  const result = Buffer.alloc(8);
  result.writeBigUInt64LE(BigInt(length));
  return result;
}

function measure(root) {
  const started = performance.now();
  const hash = createHash('sha256').update('codex-plugin-bundle-v1');
  const buffer = Buffer.alloc(64 * 1024);
  const pending = [root];
  let files = 0;
  let bytes = 0;
  if (!lstatSync(root).isDirectory()) throw new Error('Expected an installed plugin directory');
  while (pending.length) {
    const path = pending.pop();
    const rel = relative(root, path);
    if (rel && /^(?:__pycache__|\.venv)$|(?:\.pyc|\.egg-info)$/.test(basename(rel))) continue;
    const name = Buffer.from(rel);
    hash.update(lengthBytes(name.length)).update(name);
    const stat = lstatSync(path);
    if (stat.isDirectory()) {
      hash.update('directory');
      const children = readdirSync(path, { encoding: 'buffer' }).sort(Buffer.compare);
      for (const child of children.reverse()) {
        const name = child.toString('utf8');
        if (!Buffer.from(name).equals(child)) throw new Error('Unsupported non-UTF-8 plugin entry');
        pending.push(join(path, name));
      }
      continue;
    }
    if (!stat.isFile()) throw new Error('Unsupported plugin entry: ' + rel);
    hash.update('file').update(lengthBytes(stat.size));
    const fd = openSync(path, 'r');
    let read = 0;
    try {
      while (read <= stat.size) {
        const n = readSync(fd, buffer, 0, Math.min(buffer.length, stat.size + 1 - read), null);
        if (!n) break;
        hash.update(buffer.subarray(0, n));
        read += n;
      }
    } finally {
      closeSync(fd);
    }
    if (read !== stat.size) throw new Error('Plugin file changed while reading: ' + rel);
    files++;
    bytes += read;
  }
  return { root, files, bytes, elapsedMs: Math.round(performance.now() - started), contentHash: 'sha256:' + hash.digest('hex') };
}

const roots = process.argv.slice(2);
if (!roots.length) {
  console.error('Usage: node scripts/measure-codex-hook-bundle.mjs <installed-plugin-root> [...]');
  process.exitCode = 2;
}
for (const path of roots) {
  try {
    console.log(JSON.stringify(measure(resolve(path))));
  } catch (error) {
    console.error(JSON.stringify({ root: resolve(path), error: error.message }));
    process.exitCode = 1;
  }
}
