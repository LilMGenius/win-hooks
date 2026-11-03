// PowerShell 7 through the routes Microsoft documents: winget on Windows
// (https://learn.microsoft.com/powershell/scripting/install/installing-powershell-on-windows) and the
// Homebrew cask on macOS (https://learn.microsoft.com/powershell/scripting/install/installing-powershell-on-macos).
// On Linux Microsoft's route first registers its package repository with the system
// (https://learn.microsoft.com/powershell/scripting/install/install-ubuntu); agenv does not add
// package sources to a machine, so that cell is unsupported and names the page to follow instead.
import { commandAdapter } from '../../src/adapters.mjs';
import { lifecycleAdapter, route, unsupported } from '../../src/lifecycle.mjs';
import { BREW_HINT, WINGET_HINT, brew, brewStable, winget } from '../../src/managers.mjs';

const SOURCES = ['https://learn.microsoft.com/powershell/scripting/install/installing-powershell-on-windows', 'https://learn.microsoft.com/powershell/scripting/install/installing-powershell-on-macos', 'https://learn.microsoft.com/powershell/scripting/install/install-ubuntu'];

// pwsh --version prints 7.6.9 for the package winget publishes as Microsoft.PowerShell 7.6.9.0.
export const wingetVersion = (version) => (/^\d+\.\d+\.\d+$/.test(version) ? version + '.0' : version);

const windows = (verb) => route({ os: ['windows'], manager: 'winget', managerHint: WINGET_HINT, owner: 'vendor-installer', pin: 'exact', permissions: ['network', 'elevate'], installRoot: 'Program Files\\PowerShell\\7, for every user', integrity: 'winget checks the MSI against the manifest InstallerSha256', source: SOURCES[0], plan: (ctx, { version }) => winget(verb, 'Microsoft.PowerShell', wingetVersion(version)) });
// The cask links pwsh from a folder Homebrew does not own by path, so an existing copy's owner
// cannot be read from where it lives; brew itself refuses to upgrade a copy it did not install.
const macos = (verb) => route({ os: ['macos'], manager: 'brew', managerHint: BREW_HINT, owner: null, pin: 'prefix', available: (ctx) => brewStable(ctx, 'powershell', { cask: true }), permissions: ['network', 'elevate'], installRoot: '/usr/local/microsoft/powershell, for every user', integrity: 'Homebrew checks the package sha256 its cask records', source: SOURCES[1], plan: () => brew(verb, 'powershell', { cask: true }) });
const linux = unsupported('Microsoft installs PowerShell on Linux from its own package repository, which must first be registered with the system; agenv does not add package sources, so follow the linked page', SOURCES[2]);

export const adapters = [
  lifecycleAdapter({
    id: 'pwsh',
    commands: ['pwsh'],
    detect: commandAdapter({ id: 'pwsh', commands: ['pwsh'] }).detect,
    sources: SOURCES,
    defaultVersion: null,
    operations: {
      install: [windows('install'), macos('install'), linux],
      update: [windows('upgrade'), macos('upgrade'), linux],
      configure: unsupported('PowerShell profiles are profile files, which load writes through the files adapter', 'https://learn.microsoft.com/powershell/module/microsoft.powershell.core/about/about_profiles'),
      repair: unsupported('agenv does not repair PowerShell in place; update or reinstall it through the installer that owns it', SOURCES[0]),
      auth: unsupported('PowerShell holds no account', SOURCES[0]),
      service: unsupported('PowerShell runs no background service', SOURCES[0]),
      uninstall: unsupported('agenv never removes a prerequisite other tools and profiles may depend on; remove it through the installer that owns it', SOURCES[0]),
    },
  }),
];

