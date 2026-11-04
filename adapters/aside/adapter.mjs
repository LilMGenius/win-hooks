// The Aside CLI (aside; https://releases.aside.com) through Aside's own installer: on Windows
// install.ps1, which embeds the exact release it installs with that release's size and sha256 and
// checks the publisher's Authenticode signature; on macOS and Linux install.sh. agenv pins each script
// by the sha256 of its body (read 2026-11-03), which fixes the release, and runs the verified file.
// The CLI lives in %LOCALAPPDATA%\\Aside\\CLI\\versions with current as a junction to the active one.
// Settings are ~/.aside/u/0/settings.json without the account and machine paths the Q manifest names
// (routineDeviceId, paymentUse cards, communication identities, password managers); the account
// list, credentials and memory under ~/.aside are the person's and never captured.
import { existsSync, realpathSync } from 'node:fs';
import path from 'node:path';
import { commandAdapter } from '../../src/adapters.mjs';
import { LifecycleError, lifecycleAdapter, notApplicable, route, unsupported, userAuth } from '../../src/lifecycle.mjs';
import { settingsFiles } from '../settings-files.mjs';

export const SOURCES = Object.freeze({ sh: 'https://releases.aside.com/install.sh', ps1: 'https://releases.aside.com/install.ps1', skill: 'https://releases.aside.com' });
export const SCRIPTS = Object.freeze({
  '1.26.1028.2335': {
    sh: { url: SOURCES.sh, sha256: '4e1065f50852dd44e2156bd066eb44eef2c152b961ac0d815a09e61ef949cf90' },
    ps1: { url: SOURCES.ps1, sha256: '7c075f94516e91a52323edee93474e2a0e374cd1f6c4456c1874686db82cbcad' },
  },
  // The release the reference machine runs. Aside's bootstrap install.ps1 names only its newest
  // release, so this one installs from the per-architecture installer the bootstrap itself downloads
  // (releases.aside.com/cli/AsideCLI-win-<arch>-<version>-install.ps1), pinned by its sha256 (read
  // 2026-11-04; Authenticode-signed by AT YOUR SIDE INC). Aside publishes no macOS or Linux archive
  // for it that install.sh can pin, so off Windows it has no route.
  '1.26.1023.1115': {
    ps1ByArch: {
      x64: { url: 'https://releases.aside.com/cli/AsideCLI-win-x64-1.26.1023.1115-install.ps1', sha256: 'f2a4aa9789584e7cde81623582627cbb3d8d35936c18ee0d893788ae1101b19d' },
      arm64: { url: 'https://releases.aside.com/cli/AsideCLI-win-arm64-1.26.1023.1115-install.ps1', sha256: 'd42eda51d668fdac9a48a238568308c5ed82057eac514108aa300dc888329c31' },
    },
  },
});
const OMIT = Object.freeze(['routineDeviceId', 'paymentUse.cards', 'paymentUse.defaultCardId', 'paymentUse.cardPrefs', 'communication.identities', 'externalPasswordManagers']);
export const FILES = Object.freeze([
  { repo: 'configs/aside/settings.json', live: '{HOME}/.aside/u/0/settings.json', optional: true, secret: false, omit: OMIT },
  { live: '{HOME}/.aside/u/0/credentials.json', secret: true, reason: 'account credentials' },
  { live: '{HOME}/.aside/accounts.json', secret: true, reason: 'signed-in accounts' },
  { live: '{HOME}/.aside/console-state-key', secret: true, reason: 'a local encryption key' },
]);

export const parseVersion = (text) => String(text ?? '').match(/\b(\d+\.\d+\.\d+\.\d+)\b/)?.[1] ?? null;
const base = commandAdapter({ id: 'aside', commands: ['aside'], parseVersion });

export async function detect(ctx) {
  const d = await base.detect(ctx);
  if (d.route && /[\\/]Aside[\\/]CLI[\\/]/i.test(d.route.realPath + d.route.path)) {
    d.route.manager = 'aside-installer';
    d.ambiguities = d.ambiguities.filter((a) => a.kind !== 'unknown-manager');
  }
  return { ...d, settings: settingsFiles(FILES, ctx) };
}

function steps(ctx, { version }) {
  const s = SCRIPTS[version];
  const win = ctx.platform === 'win32';
  const arch = (ctx.arch ?? process.arch) === 'arm64' ? 'arm64' : 'x64';
  const script = win ? (s?.ps1 ?? s?.ps1ByArch?.[arch]) : s?.sh;
  if (!script) throw new LifecycleError('no-digest', 'agenv carries no installer digest for Aside CLI ' + version + ' on ' + (win ? 'Windows ' + arch : ctx.platform) + ' (it has ' + Object.keys(SCRIPTS).join(', ') + ')', null, 'unsupported');
  if (win) return [{ script: { ...script, shell: 'powershell' } }, { pathAdd: path.join((ctx.env ?? process.env).LOCALAPPDATA ?? path.join(ctx.home, 'AppData', 'Local'), 'Aside', 'CLI', 'current') }];
  return [{ script: { ...script, shell: 'bash' } }];
}

const ALL = ['windows', 'macos', 'linux'];
const installer = route({ os: ALL, owner: 'aside-installer', pin: 'table', permissions: ['network', 'write-home', 'path'], installRoot: '%LOCALAPPDATA%\\Aside\\CLI, for this user', integrity: "sha256 of Aside's installer, which checks the release size, sha256 and publisher signature", source: SOURCES.ps1, plan: steps });

export const adapters = [
  lifecycleAdapter({
    id: 'aside',
    commands: ['aside'],
    parseVersion,
    detect,
    sources: Object.values(SOURCES),
    defaultVersion: '1.26.1028.2335',
    operations: {
      install: installer,
      update: installer,
      configure: notApplicable("~/.aside/u/0/settings.json is a profile file load restores, merging the saved values over the live file and keeping the account and machine paths it omits", SOURCES.skill),
      repair: unsupported('Aside documents no repair; reinstall the pinned release', SOURCES.skill),
      auth: userAuth({ instruction: 'sign in to Aside yourself (aside login, or the Aside app); agenv copies no credential', source: SOURCES.skill }),
      service: unsupported('the Aside CLI runs no service agenv manages', SOURCES.skill),
      uninstall: unsupported('Aside documents no uninstall for the CLI', SOURCES.skill),
    },
  }),
];

