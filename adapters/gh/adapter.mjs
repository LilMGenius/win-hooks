// GitHub CLI from the archives GitHub publishes with each release (https://github.com/cli/cli/releases),
// checked against that release's gh_<version>_checksums.txt before unpacking, into a per-user
// folder agenv owns and onto the user PATH; no system file changes and no package manager is
// needed, so a clean machine gets the exact version a profile pins. A version without a recorded
// digest is refused, never downloaded unchecked. Signing in stays the person's own step.
import path from 'node:path';
import { commandAdapter } from '../../src/adapters.mjs';
import { LifecycleError, lifecycleAdapter, route, unsupported, userAuth } from '../../src/lifecycle.mjs';
import { archiveRoot, windowsTar } from '../../src/managers.mjs';

const SOURCES = ['https://github.com/cli/cli/releases', 'https://cli.github.com/manual/gh_auth_login'];

// From https://github.com/cli/cli/releases/download/v2.101.0/gh_2.101.0_checksums.txt, read 2026-11-03.
const ARCHIVES = Object.freeze({
  '2.101.0': {
    'windows_amd64.zip': 'bc6c814367b193cd8e713611d61e36013c0ef843b8f516458fe3eda039192794',
    'windows_arm64.zip': 'e6cbb2d4afdad3e70f3d38b8d1ebaa3a0870a897cfc0e4cf569826710b96b4fd',
    'linux_amd64.tar.gz': '9bca2d1c16825f109907a23307628a2f0698fbf99662b73a5cf0b020293072b8',
    'linux_arm64.tar.gz': 'b57e8063f18862647c9d22727c32e9da1b963f8bf9db648fe123a6975695640f',
    'macOS_amd64.zip': 'a6fd66c88e2f07d6e4e058173db341d07dd74d58cf8f19ae668293d2bb614ca3',
    'macOS_arm64.zip': 'e4303e39d8f07141c4bad4b99b01079f05029c59b27076e8fbc825c985ecdd8b',
  },
});

// The Windows zip holds bin/gh.exe at its top; the Linux and macOS archives hold one gh_<v>_<target>
// folder around bin/gh.
function archiveSteps(ctx, { version }) {
  const cpu = ctx.arch === 'arm64' ? 'arm64' : 'amd64';
  const name = ctx.platform === 'win32' ? 'windows_' + cpu + '.zip' : ctx.platform === 'darwin' ? 'macOS_' + cpu + '.zip' : 'linux_' + cpu + '.tar.gz';
  const sha256 = ARCHIVES[version]?.[name];
  if (!sha256) throw new LifecycleError('no-digest', 'agenv carries no sha256 for gh ' + version + ' ' + name + ' (it has ' + Object.keys(ARCHIVES).join(', ') + '), and it downloads nothing it cannot check', null, 'unsupported');
  const root = archiveRoot(ctx, 'gh', version);
  const unpack = ctx.platform === 'win32' ? [windowsTar(ctx), '-xf', '{archive}', '-C', root] : ['tar', '-xf', '{archive}', '-C', root, '--strip-components=1'];
  return [
    { fetch: { url: 'https://github.com/cli/cli/releases/download/v' + version + '/gh_' + version + '_' + name, sha256, as: 'archive' } },
    { mkdir: root },
    { run: unpack },
    { pathAdd: path.join(root, 'bin') },
  ];
}

const release = route({ os: ['windows', 'macos', 'linux'], name: 'GitHub release archive', manager: 'tar', owner: 'agenv', pin: 'table', permissions: ['network', 'path', 'write-home'], installRoot: 'the agenv tools folder (gh/v<version>), for this user', integrity: 'sha256 from the release gh_<version>_checksums.txt, checked before unpacking', source: SOURCES[0], plan: archiveSteps });

export const adapters = [
  lifecycleAdapter({
    id: 'gh',
    commands: ['gh'],
    detect: commandAdapter({ id: 'gh', commands: ['gh'] }).detect,
    sources: SOURCES,
    defaultVersion: '2.101.0',
    operations: {
      install: release,
      update: release,
      configure: unsupported('gh settings (config.yml) are profile files, which load writes through the files adapter', 'https://cli.github.com/manual/gh_config'),
      repair: unsupported('agenv does not repair gh in place; install the pinned version again', SOURCES[0]),
      auth: userAuth({ instruction: 'gh auth login', source: SOURCES[1] }),
      service: unsupported('gh runs no background service', SOURCES[0]),
      uninstall: unsupported('agenv never removes a prerequisite other tools and profiles may depend on; delete its folder under the agenv tools folder', SOURCES[0]),
    },
  }),
];
