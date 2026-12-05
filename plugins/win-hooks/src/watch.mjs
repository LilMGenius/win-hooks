import { existsSync, watch } from 'node:fs';
import { watchPass } from './heal.mjs';

// Let Codex finish its rename and cleanup before we restore a deleted root.
const SETTLE_MS = 200;
// Reconnect if a cache is replaced and cover dropped filesystem notifications.
const RESCAN_MS = 5_000;
// Retire copies less often than we check for deletions. This pass reads the process table.
const REAP_MS = 60_000;

export function watchRoots(host) {
  let watcher;
  let queued;
  let lastReap = 0;
  const retry = () => {
    queued ??= setTimeout(() => { queued = undefined; scan(); }, SETTLE_MS);
  };
  const connect = () => {
    if (watcher || !existsSync(host.cacheDir)) return;
    const current = watch(host.cacheDir, { recursive: true }, (event, filename) => {
      if (event === 'rename' && (!filename || filename.split(/[\\/]/).length <= 3)) retry();
    });
    watcher = current;
    current.on('error', () => current.close());
    current.on('close', () => { watcher = undefined; });
  };
  function scan(starting = false) {
    try { connect(); } catch (error) { console.error(host.label + ' cache watch - ' + error.message); }
    try {
      const now = Date.now();
      const reap = now - lastReap >= REAP_MS;
      if (reap) lastReap = now;
      for (const line of watchPass(host, { starting, reap })) console.error('win-hooks: ' + line);
    } catch (error) {
      console.error(host.label + ' root repair - ' + error.message);
    }
  }
  scan(true);
  console.log('win-hooks: watching ' + host.label + ' plugin roots');
  setInterval(scan, RESCAN_MS);
}
