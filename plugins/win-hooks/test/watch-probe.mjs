import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { spawn } from 'node:child_process';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';

const home = process.argv[2];
const base = join(home, '.codex/plugins/cache/test/example');
const old = join(base, '1.0.0');
const next = join(base, '1.1.0');
const write = (root, body) => {
  mkdirSync(join(root, '.codex-plugin'), { recursive: true });
  writeFileSync(join(root, '.codex-plugin/plugin.json'), '{"name":"example","hooks":"./hooks.json"}');
  writeFileSync(join(root, 'hooks.json'), body);
};
const original = '{"hooks":{"SessionStart":[]}}\n';
write(old, original);

const cli = fileURLToPath(new URL('../bin/win-hooks.mjs', import.meta.url));
const child = spawn(process.execPath, [cli, 'watch', 'codex'], {
  env: { ...process.env, HOME: home, USERPROFILE: home }, stdio: ['ignore', 'pipe', 'inherit'], windowsHide: true,
});
const closed = once(child, 'close');
const output = createInterface({ input: child.stdout });
try {
  const [line] = await Promise.race([once(output, 'line'), closed.then(([code]) => [`exited ${code}`])]);
  assert.match(line, /watching Codex plugin roots/);
  // Model Codex's order: publish the new version first, then delete the old one.
  write(next, '{"hooks":{"Stop":[]}}\n');
  rmSync(old, { recursive: true });
  // Filesystem notifications should beat the periodic rescan. Leave headroom for CI I/O.
  const deadline = Date.now() + 4_000;
  for (;;) {
    try {
      assert.equal(readFileSync(join(old, 'hooks.json'), 'utf8'), original);
      break;
    } catch (error) {
      if (error.code !== 'ENOENT' || Date.now() >= deadline) throw error;
      await delay(25);
    }
  }
  assert.deepEqual(readdirSync(old).sort(), ['.codex-plugin', 'hooks.json']);
  assert.equal(readFileSync(join(next, 'hooks.json'), 'utf8'), '{"hooks":{"Stop":[]}}\n');
} finally {
  child.kill();
  await closed;
}
