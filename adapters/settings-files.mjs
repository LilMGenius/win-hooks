// A tool's settings files, read without writing: for each file an adapter declares, whether it
// exists and its sha256, so detection reports what a save would capture and a secret is only named.
// The profile layout (repo, live, optional, secret) is what D merges into adapters/profile-files.json.
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';

export function livePath(live, ctx) {
  const env = ctx.env ?? process.env;
  const home = ctx.home ?? env.USERPROFILE ?? env.HOME;
  return path.normalize(live.replace('{HOME}', home).replace('{LOCALAPPDATA}', env.LOCALAPPDATA ?? path.join(home, 'AppData', 'Local')));
}

export function settingsFiles(files, ctx) {
  return files.map((f) => {
    const file = livePath(f.live, ctx);
    const present = existsSync(file) && statSync(file).isFile();
    // A secret is reported present or absent only; its bytes are never read.
    const sha256 = present && !f.secret ? createHash('sha256').update(readFileSync(file)).digest('hex') : null;
    return { live: f.live, repo: f.repo ?? null, secret: f.secret === true, present, sha256 };
  });
}

