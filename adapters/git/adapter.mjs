// Git through the routes git-scm.com publishes for each OS: winget on Windows
// (https://git-scm.com/downloads/win), Homebrew on macOS (https://git-scm.com/downloads/mac) and
// the distribution's package manager on Linux (https://git-scm.com/downloads/linux). Each manager
// verifies the bytes it installs: winget against the manifest's InstallerSha256, Homebrew against
// the bottle's sha256 in its formula, apt against the signed repository index. agenv never
// uninstalls git, since other tools and profiles depend on it.
// On Windows a fresh install takes MinGit, the minimal Git for Windows build meant for tools that
// call git, from its GitHub release, checked against the digest GitHub records for the asset, into
// the agenv tools folder for this user: no installer, no elevation, the exact version.
import path from 'node:path';
import { commandAdapter } from '../../src/adapters.mjs';
import { LifecycleError, lifecycleAdapter, route, unsupported } from '../../src/lifecycle.mjs';
import { APT_HINT, BREW_HINT, WINGET_HINT, apt, aptCandidate, archiveRoot, brew, brewStable, winget, windowsTar } from '../../src/managers.mjs';

const SOURCES = ['https://git-scm.com/downloads/win', 'https://git-scm.com/downloads/mac', 'https://git-scm.com/downloads/linux', 'https://github.com/git-for-windows/git/releases'];

// The version agenv installs when a tool needs git and the profile names none: the latest Git for
// Windows release when this was written (v2.56.0.windows.4, read 2026-11-03).
const DEFAULT = '2.56.0.4';
// sha256 of each MinGit asset as the GitHub release API records it, read 2026-11-03.
const MINGIT = Object.freeze({ '2.56.0.4': { x64: 'e3bf78351fe777fba47ddee5950082f8a98bb0f02604fdc7ba3ee2cb68ffa877' } });

function mingitSteps(ctx, { version }) {
  const sha256 = MINGIT[version]?.[ctx.arch === 'arm64' ? 'arm64' : 'x64'];
  if (!sha256) throw new LifecycleError('no-digest', 'agenv carries no sha256 for MinGit ' + version + ' on ' + (ctx.arch ?? 'x64') + ' (it has ' + Object.keys(MINGIT).join(', ') + '), and it downloads nothing it cannot check', null, 'unsupported');
  const [, base, build] = version.match(/^(\d+\.\d+\.\d+)(?:\.(\d+))?$/) ?? [];
  const tag = 'v' + base + '.windows.' + (build ?? '1');
  const root = archiveRoot(ctx, 'git', version);
  return [
    { fetch: { url: 'https://github.com/git-for-windows/git/releases/download/' + tag + '/MinGit-' + version + '-64-bit.zip', sha256, as: 'archive' } },
    { mkdir: root },
    { run: [windowsTar(ctx), '-xf', '{archive}', '-C', root] },
    { pathAdd: path.join(root, 'cmd') },
  ];
}
const mingit = route({ os: ['windows'], name: 'MinGit release archive', manager: 'tar', owner: 'agenv', pin: 'table', permissions: ['network', 'path', 'write-home'], installRoot: 'the agenv tools folder (git/v<version>), for this user', integrity: 'sha256 GitHub records for the release asset, checked before unpacking', source: SOURCES[3], offers: async (ctx, v) => Boolean(MINGIT[v]?.[ctx.arch === 'arm64' ? 'arm64' : 'x64']), plan: mingitSteps });

// git --version prints 2.47.1.windows.2 for the second Windows build of 2.47.1, which winget
// publishes as Git.Git 2.47.1.2; the first build is plain 2.47.1 in both.
export function parseVersion(text) {
  const m = String(text).match(/git version (\d+\.\d+\.\d+)(?:\.windows\.(\d+))?/);
  if (!m) return null;
  return m[2] && m[2] !== '1' ? m[1] + '.' + m[2] : m[1];
}

const windows = (verb) => route({ os: ['windows'], manager: 'winget', managerHint: WINGET_HINT, owner: 'vendor-installer', pin: 'exact', permissions: ['network', 'elevate'], installRoot: 'Program Files\\Git, for every user', integrity: 'winget checks the installer against the manifest InstallerSha256', source: SOURCES[0], plan: (ctx, { version }) => winget(verb, 'Git.Git', version) });
const macos = (verb) => route({ os: ['macos'], manager: 'brew', managerHint: BREW_HINT, owner: 'homebrew', pin: 'prefix', available: (ctx) => brewStable(ctx, 'git'), permissions: ['network'], installRoot: 'the Homebrew prefix', integrity: 'Homebrew checks the bottle sha256 its formula records', source: SOURCES[1], plan: () => brew(verb, 'git') });
const linux = (upgrade) => route({ os: ['linux'], manager: 'apt-get', managerHint: APT_HINT, owner: 'system-package', pin: 'prefix', available: (ctx) => aptCandidate(ctx, 'git'), permissions: ['network', 'elevate'], installRoot: '/usr, for every user', integrity: 'apt checks packages against the signed repository index', source: SOURCES[2], plan: (ctx) => apt(ctx, 'git', { upgrade }) });

export const adapters = [
  lifecycleAdapter({
    id: 'git',
    commands: ['git'],
    parseVersion,
    detect: commandAdapter({ id: 'git', commands: ['git'], parseVersion }).detect,
    sources: SOURCES,
    defaultVersion: DEFAULT,
    operations: {
      install: [mingit, windows('install'), macos('install'), linux(false)],
      update: [windows('upgrade'), macos('upgrade'), linux(true)],
      configure: unsupported('git settings are profile files (.gitconfig), which load writes through the files adapter', 'https://git-scm.com/docs/git-config#FILES'),
      repair: unsupported('agenv does not repair git in place; update or reinstall it through the installer that owns it', SOURCES[0]),
      auth: unsupported('git holds no account; credentials belong to its credential helper or the hosting service CLI', 'https://git-scm.com/docs/gitcredentials'),
      service: unsupported('git runs no background service', 'https://git-scm.com/docs/git'),
      uninstall: unsupported('agenv never removes a prerequisite other tools and profiles may depend on; remove it through the installer that owns it', SOURCES[0]),
    },
  }),
];

