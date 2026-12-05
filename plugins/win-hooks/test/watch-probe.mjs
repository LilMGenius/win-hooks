import assert from 'node:assert/strict';
import { once } from 'node:events';
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { spawn } from 'node:child_process';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';

const home = process.argv[2];
const base = join(home, '.codex/plugins/cache/test/example');
const old = join(base, '1.0.0');
const next = join(base, '1.1.0');
const unobserved = join(base, '0.9.0');
const write = (root, body) => {
  mkdirSync(join(root, '.codex-plugin'), { recursive: true });
  writeFileSync(join(root, '.codex-plugin/plugin.json'), '{"name":"example","hooks":"./hooks.json"}');
  writeFileSync(join(root, 'hooks.json'), body);
};
const original = '{"hooks":{"SessionStart":[]}}\n';
const patched = '{"hooks":{"UserPromptSubmit":[]}}\n';
write(old, original);
const state = join(home, '.codex/win-hooks');
mkdirSync(state, { recursive: true });
writeFileSync(join(state, 'roots.json'), JSON.stringify({ [unobserved]: new Date().toISOString() }));

const cli = fileURLToPath(new URL('../bin/win-hooks.mjs', import.meta.url));
const child = spawn(process.execPath, [cli, 'watch', 'codex'], {
  env: { ...process.env, HOME: home, USERPROFILE: home }, stdio: ['ignore', 'pipe', 'inherit'], windowsHide: true,
});
const closed = once(child, 'close');
const output = createInterface({ input: child.stdout });
async function waitFor(content, file) {
  // Leave headroom for CI I/O. Notifications should beat the periodic rescan.
  const deadline = Date.now() + 4_000;
  for (;;) {
    try {
      if (readFileSync(file(), 'utf8') === content) return;
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
    }
    if (Date.now() >= deadline) throw new Error('watcher did not preserve the expected contents');
    await delay(25);
  }
}
try {
  const [line] = await Promise.race([once(output, 'line'), closed.then(([code]) => [`exited ${code}`])]);
  assert.match(line, /watching Codex plugin roots/);
  assert.equal(existsSync(unobserved), false, 'a missing original must never get the current build');
  // A hook repair can change the approved files without replacing the directory.
  writeFileSync(join(old, 'hooks.json'), patched);
  const archive = join(state, 'retained/test/example/1.0.0');
  await waitFor(patched, () => join(archive, readFileSync(join(archive, 'current'), 'utf8'), 'hooks.json'));
  // Model Codex's order: publish the new version first, then delete the old one.
  write(next, '{"hooks":{"Stop":[]}}\n');
  rmSync(old, { recursive: true });
  await waitFor(patched, () => join(old, 'hooks.json'));
  assert.deepEqual(readdirSync(old).sort(), ['.codex-plugin', 'hooks.json']);
  assert.equal(readFileSync(join(next, 'hooks.json'), 'utf8'), '{"hooks":{"Stop":[]}}\n');
} finally {
  child.kill();
  await closed;
}
