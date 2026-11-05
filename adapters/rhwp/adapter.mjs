// Release archives and hashes: https://github.com/edwardkim/rhwp/releases/tag/v0.8.7
import path from 'node:path';
import { commandAdapter } from '../../src/adapters.mjs';
import { LifecycleError, lifecycleAdapter, route, unsupported } from '../../src/lifecycle.mjs';
import { archiveRoot, windowsTar } from '../../src/managers.mjs';

const source = 'https://github.com/edwardkim/rhwp/releases/tag/v0.8.7';
const hashes = {
  'windows-x86_64.zip': 'f7ac326e98f595ae8fecd8da7a614ee9a37db77bdf938782a8e07c9da473ec6f',
  'linux-x86_64.tar.gz': 'f1e541a25cfe76b6bc1daf18bf9c1f9a5ac5e03e2c01b188daaf54107214f631',
  'linux-aarch64.tar.gz': 'c4a70f5ed11b99586ee89d1ac9069145d58a0831d00e87858bb01626e2ebf313',
};
export function archiveSteps(ctx, { version }) {
  const cpu = ctx.arch === 'x64' ? 'x86_64' : ctx.arch === 'arm64' ? 'aarch64' : ctx.arch;
  const target = ctx.platform === 'win32' ? 'windows-' + cpu + '.zip' : 'linux-' + cpu + '.tar.gz';
  const sha256 = version === '0.8.7' && hashes[target];
  if (!sha256) throw new LifecycleError('no-digest', 'No verified rhwp archive for ' + version + ' ' + target, null, 'unsupported');
  const root = archiveRoot(ctx, 'rhwp', version);
  return [
    { fetch: { url: 'https://github.com/edwardkim/rhwp/releases/download/v' + version + '/rhwp-v' + version + '-' + target, sha256, as: 'archive' } },
    { mkdir: root },
    { run: [ctx.platform === 'win32' ? windowsTar(ctx) : 'tar', '-xf', '{archive}', '-C', root] },
    { pathAdd: path.join(root, 'rhwp') },
  ];
}
const release = route({ os: ['windows', 'linux'], name: 'GitHub release archive', manager: 'tar', owner: 'agenv', pin: 'table', permissions: ['network', 'path', 'write-home'], installRoot: 'the agenv tools folder (rhwp/v<version>)', integrity: 'SHA-256 from the release', source, plan: archiveSteps });
const no = (reason) => unsupported(reason, source);
export const adapters = [lifecycleAdapter({
  id: 'rhwp', commands: ['rhwp'], detect: commandAdapter({ id: 'rhwp', commands: ['rhwp'] }).detect,
  sources: [source], defaultVersion: '0.8.7',
  operations: { install: release, update: release, configure: no('rhwp has no profile settings to restore'), repair: no('install the pinned release again'), auth: no('rhwp has no account'), service: no('rhwp runs no service'), uninstall: no('remove its agenv tools folder manually') },
})];
