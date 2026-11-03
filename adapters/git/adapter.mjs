// Git through the routes git-scm.com publishes for each OS: winget on Windows
// (https://git-scm.com/downloads/win), Homebrew on macOS (https://git-scm.com/downloads/mac) and
// the distribution's package manager on Linux (https://git-scm.com/downloads/linux). Each manager
// verifies the bytes it installs: winget against the manifest's InstallerSha256, Homebrew against
// the bottle's sha256 in its formula, apt against the signed repository index. agenv never
// uninstalls git, since other tools and profiles depend on it.
import { commandAdapter } from '../../src/adapters.mjs';
import { lifecycleAdapter, route, unsupported } from '../../src/lifecycle.mjs';
import { APT_HINT, BREW_HINT, WINGET_HINT, apt, aptCandidate, brew, brewStable, winget } from '../../src/managers.mjs';

const SOURCES = ['https://git-scm.com/downloads/win', 'https://git-scm.com/downloads/mac', 'https://git-scm.com/downloads/linux'];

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
    defaultVersion: null,
    operations: {
      install: [windows('install'), macos('install'), linux(false)],
      update: [windows('upgrade'), macos('upgrade'), linux(true)],
      configure: unsupported('git settings are profile files (.gitconfig), which load writes through the files adapter', 'https://git-scm.com/docs/git-config#FILES'),
      repair: unsupported('agenv does not repair git in place; update or reinstall it through the installer that owns it', SOURCES[0]),
      auth: unsupported('git holds no account; credentials belong to its credential helper or the hosting service CLI', 'https://git-scm.com/docs/gitcredentials'),
      service: unsupported('git runs no background service', 'https://git-scm.com/docs/git'),
      uninstall: unsupported('agenv never removes a prerequisite other tools and profiles may depend on; remove it through the installer that owns it', SOURCES[0]),
    },
  }),
];

