// Downloads that can only ever hand back verified bytes. The body streams into a temporary file
// beside the cache while being hashed; only a matching sha256 renames it to its digest-named
// cache entry, so a truncated, interrupted or wrong file is deleted and never returned, and a
// cache hit is re-hashed before use. A transient failure (no connection, reset, 5xx) is retried
// at most twice; a wrong digest is not transient and is never retried.
import { createHash, randomUUID } from 'node:crypto';
import { closeSync, createReadStream, existsSync, mkdirSync, openSync, renameSync, rmSync, writeSync } from 'node:fs';
import path from 'node:path';
import { Readable, Transform, Writable } from 'node:stream';
import { pipeline } from 'node:stream/promises';

export class DownloadError extends Error {
  constructor(code, message, transient = false) {
    super(message);
    this.code = code;
    this.transient = transient;
  }
}

// The body is written with plain synchronous writes: fs.WriteStream batches chunks into writev, which
// crashed the Node 26.13 single-executable build with 'h.writev is not a function' inside
// fs.writev (measured 2026-11-03 loading a snapshot on the clean Windows guest); the cause inside
// that build is not isolated, so the download avoids WriteStream altogether.
function fileSink(file) {
  const fd = openSync(file, 'w');
  let closed = false;
  const close = () => { if (!closed) { closed = true; closeSync(fd); } };
  return new Writable({ write(chunk, _, done) { try { writeSync(fd, chunk); done(); } catch (e) { done(e); } }, final(done) { try { close(); done(); } catch (e) { done(e); } }, destroy(err, done) {
    // destroy runs with the error that ended the stream; after a clean finish close() has already
    // run and is a no-op, so a close failure here is never the cause to report.
    try { close(); } catch { /* the stream's own error, if any, is what done reports */ }
    done(err);
  } });
}

async function hashFile(file) {
  const h = createHash('sha256');
  await pipeline(createReadStream(file), new Transform({ transform(chunk, _, done) { h.update(chunk); done(); } }));
  return h.digest('hex');
}

// timeoutMs bounds how long the server may go without sending a byte, never the whole transfer, so
// a large file on a slow link completes while a stalled one is cut off (measured 2026-11-04: the
// 338 MB Claude Code binary at about 2 MB/s was aborted at 250 MB under a whole-transfer limit).
async function attempt({ url, sha256, cacheDir, fetchImpl, signal, timeoutMs }) {
  const temp = path.join(cacheDir, '.partial-' + randomUUID());
  const hash = createHash('sha256');
  let bytes = 0;
  const quiet = new AbortController();
  let idle;
  const arm = () => { clearTimeout(idle); idle = setTimeout(() => quiet.abort(new Error('the server sent nothing for ' + timeoutMs / 1000 + ' s')), timeoutMs); };
  const abort = signal ? AbortSignal.any([signal, quiet.signal]) : quiet.signal;
  try {
    let res;
    arm();
    try { res = await fetchImpl(url, { signal: abort, redirect: 'follow' }); }
    catch (e) { throw new DownloadError('fetch-failed', 'could not fetch ' + url + ': ' + e.message, !signal?.aborted); }
    if (!res.ok) throw new DownloadError('http-' + res.status, url + ' answered ' + res.status, res.status >= 500);
    const expected = Number(res.headers.get('content-length'));
    try {
      await pipeline(Readable.fromWeb(res.body), new Transform({ transform(chunk, _, done) { arm(); hash.update(chunk); bytes += chunk.length; done(null, chunk); } }), fileSink(temp));
    } catch (e) { throw new DownloadError('interrupted', 'download of ' + url + ' stopped after ' + bytes + ' bytes: ' + (quiet.signal.aborted ? quiet.signal.reason.message : e.message), !signal?.aborted); }
    // content-length counts the encoded body; a gzip-encoded response decodes to more bytes, and
    // the sha256 below guards those bytes either way.
    if (expected && !res.headers.get('content-encoding') && bytes !== expected) throw new DownloadError('truncated', url + ' sent ' + bytes + ' of ' + expected + ' bytes', true);
    const got = hash.digest('hex');
    if (got !== sha256) throw new DownloadError('digest-mismatch', url + ' has sha256 ' + got + ', expected ' + sha256);
    const final = path.join(cacheDir, sha256);
    renameSync(temp, final);
    return { path: final, bytes, sha256: got, cached: false };
  } finally {
    clearTimeout(idle);
    rmSync(temp, { force: true });
  }
}

export async function download({ url, sha256, cacheDir, fetchImpl = fetch, signal, timeoutMs = 120_000, attempts = 3 }) {
  if (!/^[0-9a-f]{64}$/.test(sha256 ?? '')) throw new DownloadError('missing-digest', 'a download needs its sha256 before it starts');
  mkdirSync(cacheDir, { recursive: true });
  const final = path.join(cacheDir, sha256);
  if (existsSync(final)) {
    if ((await hashFile(final)) === sha256) return { path: final, bytes: null, sha256, cached: true };
    rmSync(final, { force: true });
  }
  let last;
  for (let i = 0; i < attempts; i++) {
    try { return { ...(await attempt({ url, sha256, cacheDir, fetchImpl, signal, timeoutMs })), attempts: i + 1 }; }
    catch (e) {
      last = e;
      if (!e.transient || signal?.aborted) break;
    }
  }
  throw last;
}
