// Node.js through the routes nodejs.org publishes (https://nodejs.org/en/download): winget's
// OpenJS.NodeJS.LTS package on Windows, which installs nodejs.org's own MSI, and the prebuilt
// tarball on macOS and Linux, whose sha256 agenv carries from that release's SHASUMS256.txt (signed
// by the release keys) and checks before unpacking. The tarball goes into a per-user folder agenv
// owns and onto the login PATH, so no system file changes. A version without a recorded digest is
// refused, never downloaded unchecked. agenv never uninstalls Node, since other tools need it.
import path from 'node:path';
import { commandAdapter } from '../../src/adapters.mjs';
import { LifecycleError, freshLaunch, lifecycleAdapter, route, unsupported } from '../../src/lifecycle.mjs';
import { WINGET_HINT, archiveRoot, userToolRoot, winget, wingetOffers, windowsTar } from '../../src/managers.mjs';

const SOURCES = ['https://nodejs.org/en/download', 'https://github.com/microsoft/winget-pkgs/tree/master/manifests/o/OpenJS/NodeJS/LTS'];

// From https://nodejs.org/dist/v24.22.1/SHASUMS256.txt, read 2026-11-03.
export const TARBALLS = Object.freeze({
  '24.22.1': {
    'darwin-arm64': '654ba79de6155647e22321932b45f2a1ccb705976cc337c9b8e278beb085a628',
    'darwin-x64': '65e450f90a6eaacd5000f611861c4ce65fadc87f813795dc4ed0c0e5f2fca2d4',
    'linux-arm64': 'dbabf7a1cbf947e6059ffad2c27b80041db97dea1e553b62afdee7f13fca336e',
    'linux-x64': '6c172a9ab6718f7b801fb5a7bd486af2ee5e32758086a04b84fcce2aa77095e6',
  },
});

export function tarballSteps(ctx, { version }) {
  const target = (ctx.platform === 'darwin' ? 'darwin' : 'linux') + '-' + (ctx.arch === 'arm64' ? 'arm64' : 'x64');
  const sha256 = TARBALLS[version]?.[target];
  if (!sha256) throw new LifecycleError('no-digest', 'agenv carries no sha256 for node ' + version + ' on ' + target + ' (it has ' + Object.keys(TARBALLS).join(', ') + '), and it downloads nothing it cannot check', null, 'unsupported');
  const root = userToolRoot(ctx, 'node', version);
  return [
    { fetch: { url: 'https://nodejs.org/dist/v' + version + '/node-v' + version + '-' + target + '.tar.xz', sha256, as: 'archive' } },
    { mkdir: root },
    { run: ['tar', '-xJf', '{archive}', '-C', root, '--strip-components=1'] },
    { pathAdd: path.join(root, 'bin') },
  ];
}

// nodejs.org's own zip for the exact version, checked against that release's SHASUMS256.txt, for a
// version winget no longer offers.
const sums = async (ctx, version) => {
  const res = await (ctx.fetchImpl ?? fetch)('https://nodejs.org/dist/v' + version + '/SHASUMS256.txt', { signal: AbortSignal.timeout(60_000) });
  if (!res.ok) return null;
  const file = 'node-v' + version + '-win-' + (ctx.arch === 'arm64' ? 'arm64' : 'x64') + '.zip';
  const line = (await res.text()).split(/\r?\n/).find((l) => l.endsWith('  ' + file));
  return line ? { file, sha256: line.split(' ')[0] } : null;
};
async function zipApply(ctx, { version }, { runSteps }) {
  const got = await sums(ctx, version);
  if (!got) return { status: 'unsupported', summary: 'nodejs.org lists no Windows zip for ' + version, records: [] };
  const root = archiveRoot(ctx, 'node', version);
  return { records: await runSteps([{ fetch: { url: 'https://nodejs.org/dist/v' + version + '/' + got.file, sha256: got.sha256, as: 'archive' } }, { mkdir: root }, { run: [windowsTar(ctx), '-xf', '{archive}', '-C', root, '--strip-components=1'] }, { pathAdd: root }], ctx) };
}
const zip = route({ os: ['windows'], name: 'nodejs.org zip', owner: 'agenv', pin: 'exact', permissions: ['network', 'path', 'write-home'], installRoot: 'the agenv tools folder, for this user', integrity: 'sha256 from the release SHASUMS256.txt, checked before unpacking', source: SOURCES[0], offers: async (ctx, v) => Boolean(await sums(ctx, v)), plan: () => [], apply: zipApply, verify: async (after, { version }, ctx) => { const l = await freshLaunch(ctx, 'node'); if (l.status !== 'satisfied') return false; after.launch = { selected: l.selected, version: (l.versionText.match(/v?(\d+\.\d+\.\d+)/) ?? [])[1] ?? null }; return after.launch.version === version; } });

const windows = (verb) => route({ os: ['windows'], name: 'winget OpenJS.NodeJS.LTS', offers: (ctx, v) => wingetOffers(ctx, 'OpenJS.NodeJS.LTS', v), manager: 'winget', managerHint: WINGET_HINT, owner: 'vendor-installer', pin: 'exact', permissions: ['network', 'elevate'], installRoot: 'Program Files\\nodejs, for every user', integrity: 'winget checks the nodejs.org MSI against the manifest InstallerSha256', source: SOURCES[1], plan: (ctx, { version }) => winget(verb, 'OpenJS.NodeJS.LTS', version) });
const tarball = route({ os: ['macos', 'linux'], manager: 'tar', owner: 'agenv', pin: 'table', permissions: ['network', 'path', 'write-home'], installRoot: '~/.local/share/agenv/tools/node/v<version>, for this user', integrity: 'sha256 from the release SHASUMS256.txt, checked before unpacking', source: SOURCES[0], plan: tarballSteps });

export const adapters = [
  lifecycleAdapter({
    id: 'node',
    commands: ['node'],
    detect: commandAdapter({ id: 'node', commands: ['node'] }).detect,
    sources: SOURCES,
    defaultVersion: '24.22.1',
    operations: {
      install: [windows('install'), zip, tarball],
      update: [windows('upgrade'), zip, tarball],
      configure: unsupported('npm and Node settings (.npmrc) are profile files, which load writes through the files adapter', 'https://docs.npmjs.com/cli/configuring-npm/npmrc'),
      repair: unsupported('agenv does not repair Node in place; update or reinstall it through the installer that owns it', SOURCES[0]),
      auth: unsupported('Node holds no account; a registry token in .npmrc is a secret the person adds', 'https://docs.npmjs.com/cli/configuring-npm/npmrc'),
      service: unsupported('Node runs no background service of its own', SOURCES[0]),
      uninstall: unsupported('agenv never removes a prerequisite other tools and profiles may depend on; remove it through the installer that owns it', SOURCES[0]),
    },
  }),
];

