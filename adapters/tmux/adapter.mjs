// tmux, a terminal session tool that needs a POSIX system. Its README
// (https://github.com/tmux/tmux/wiki/Installing) points to the platform package managers: Homebrew
// on macOS and the distribution's packages on Linux (apt here). Windows has no native tmux; it
// runs inside WSL, where agenv treats the distribution as a Linux machine of its own, so the
// Windows cell is unsupported with that explanation and never swapped for another tool.
import { commandAdapter } from '../../src/adapters.mjs';
import { lifecycleAdapter, notApplicable, route, unsupported } from '../../src/lifecycle.mjs';
import { APT_HINT, BREW_HINT, apt, aptCandidate, brew, brewStable } from '../../src/managers.mjs';

const SOURCE = 'https://github.com/tmux/tmux/wiki/Installing';
export const NO_WINDOWS = 'tmux needs a POSIX system and has no Windows build; run it inside WSL, where agenv manages the distribution as Linux, or choose a Windows tool yourself';

// tmux -V prints "tmux 3.4" (and "tmux next-3.5" for development builds).
export const parseVersion = (text) => String(text).match(/tmux (?:next-)?(\d+\.\d+[a-z]?)/)?.[1] ?? null;

const mac = (verb) => route({ os: ['macos'], manager: 'brew', managerHint: BREW_HINT, owner: 'homebrew', pin: 'prefix', available: (ctx) => brewStable(ctx, 'tmux'), permissions: ['network'], installRoot: 'the Homebrew prefix', integrity: 'Homebrew checks the bottle sha256 its formula records', source: SOURCE, plan: () => brew(verb, 'tmux') });
const linux = (upgrade) => route({ os: ['linux'], manager: 'apt-get', managerHint: APT_HINT, owner: 'system-package', pin: 'prefix', available: (ctx) => aptCandidate(ctx, 'tmux'), permissions: ['network', 'elevate'], installRoot: '/usr, for every user', integrity: 'apt checks packages against the signed repository index', source: SOURCE, plan: (ctx) => apt(ctx, 'tmux', { upgrade }) });
const windows = unsupported(NO_WINDOWS, 'https://learn.microsoft.com/windows/wsl/about', { os: ['windows'] });

export const adapters = [
  lifecycleAdapter({
    id: 'tmux',
    commands: ['tmux'],
    versionArgs: ['-V'],
    parseVersion,
    detect: commandAdapter({ id: 'tmux', commands: ['tmux'], versionArgs: ['-V'], parseVersion }).detect,
    sources: [SOURCE],
    operations: {
      install: [mac('install'), linux(false), windows],
      update: [mac('upgrade'), linux(true), windows],
      configure: notApplicable('~/.tmux.conf is a profile file the files adapter writes when selected', 'https://github.com/tmux/tmux/wiki/Getting-Started#configuring-tmux'),
      repair: unsupported('agenv does not repair tmux in place; reinstall it through the manager that owns it', SOURCE),
      auth: notApplicable('tmux holds no account', SOURCE),
      service: notApplicable('agenv starts no tmux server; sessions are the person\'s', SOURCE),
      uninstall: unsupported('agenv does not remove a session tool that may hold running sessions', SOURCE),
    },
  }),
];

