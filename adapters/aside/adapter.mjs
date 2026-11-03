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
});
export const OMIT = Object.freeze(['routineDeviceId', 'paymentUse.cards', 'paymentUse.defaultCardId', 'paymentUse.cardPrefs', 'communication.identities', 'externalPasswordManagers']);
export const FILES = Object.freeze([
  { repo: 'configs/aside/settings.json', live: '{HOME}/.aside/u/0/settings.json', optional: true, secret: false, omit: OMIT },
  { live: '{HOME}/.aside/u/0/credentials.json', secret: true, reason: 'account credentials' },
  { live: '{HOME}/.aside/accounts.json', secret: true, reason: 'signed-in accounts' },
  { live: '{HOME}/.aside/console-state-key', secret: true, reason: 'a local encryption key' },
]);

// Removes the omitted paths from a settings object, so a capture never carries them.
export function stripOmitted(settings) {
  const out = structuredClone(settings);
  for (const p of OMIT) {
    const keys = p.split('.');
    let node = out;
    for (const k of keys.slice(0, -1)) node = node?.[k];
    if (node && typeof node === 'object') delete node[keys.at(-1)];
  }
  return out;
}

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
  if (!s) throw new LifecycleError('no-digest', 'agenv carries no installer digest for Aside CLI ' + version + ' (it has ' + Object.keys(SCRIPTS).join(', ') + ')', null, 'unsupported');
  if (ctx.platform === 'win32') return [{ script: { ...s.ps1, shell: 'powershell' } }, { pathAdd: path.join((ctx.env ?? process.env).LOCALAPPDATA ?? path.join(ctx.home, 'AppData', 'Local'), 'Aside', 'CLI', 'current') }];
  return [{ script: { ...s.sh, shell: 'bash' } }];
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

