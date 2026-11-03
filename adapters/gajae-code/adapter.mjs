// gajae-code (Yeachan-Heo/gajae-code) through its documented command contract: the command is gjc
// (the Hangul alias 가재씨 exists only on package-manager installs; standalone binaries expose gjc),
// installed by the tagged installer the README recommends, pinned by the sha256 of the script at
// that tag and passed --ref so the release is exact. The installer itself verifies the release
// binary against the published gajae-release-binaries.sha256, runs --version and --smoke-test, and
// never replaces a working gjc on failure (docs/install.md). Prebuilt binaries exist for Linux x64
// and arm64 (glibc only), macOS arm64 and x64, and Windows x64; Windows arm64 has none. Update is the
// same pinned installer at the new tag, since gjc update follows the newest release rather than a
// pin. No uninstall is documented, so none is guessed; ~/.gjc agent data is the person's.
import path from 'node:path';
import { commandAdapter } from '../../src/adapters.mjs';
import { LifecycleError, lifecycleAdapter, notApplicable, route, unsupported, userAuth } from '../../src/lifecycle.mjs';

export const SOURCES = Object.freeze({
  readme: 'https://github.com/Yeachan-Heo/gajae-code/blob/main/README.md',
  install: 'https://github.com/Yeachan-Heo/gajae-code/blob/main/docs/install.md',
  releases: 'https://github.com/Yeachan-Heo/gajae-code/releases',
});

// The tagged installers, read 2026-11-03.
export const RELEASES = Object.freeze({
  '0.19.3': {
    sh: { url: 'https://raw.githubusercontent.com/Yeachan-Heo/gajae-code/v0.19.3/scripts/install.sh', sha256: 'f7d8ccf6be2a53b82453e4f5717212843a654c23ff1435a8c691da288956de96' },
    ps1: { url: 'https://raw.githubusercontent.com/Yeachan-Heo/gajae-code/v0.19.3/scripts/install.ps1', sha256: '1454895755b7ef3e030b7cd34b6d35c3a05d6bf82beeb10e94ea010183ca1884' },
  },
});

export const parseVersion = (text) => String(text ?? '').match(/\b(\d+\.\d+\.\d+(?:-[0-9A-Za-z.]+)?)\b/)?.[1] ?? null;
const base = commandAdapter({ id: 'gajae-code', commands: ['gjc'], parseVersion });

// A gjc that does not answer as gajae-code is another program holding the name.
export async function detect(ctx) {
  const d = await base.detect(ctx);
  if (d.route && /[\\/](\.local[\\/]bin|gjc)[\\/]gjc(\.exe)?$/i.test(d.route.realPath)) {
    d.route.manager = 'gjc-installer';
    d.ambiguities = d.ambiguities.filter((a) => a.kind !== 'unknown-manager');
  }
  if (d.executable && !d.route?.version) d.ambiguities.push({ kind: 'foreign-command', detail: d.route?.realPath + ' is named gjc but does not report a gajae-code version' });
  return d;
}

function installSteps(ctx, { version }) {
  const r = RELEASES[version];
  if (!r) throw new LifecycleError('no-digest', 'agenv carries no installer digest for gajae-code ' + version + ' (it has ' + Object.keys(RELEASES).join(', ') + ')', null, 'unsupported');
  if (ctx.platform === 'win32') {
    if (ctx.arch && ctx.arch !== 'x64') throw new LifecycleError('no-binary', 'gajae-code publishes no Windows ' + ctx.arch + ' binary', null, 'unsupported');
    return [{ script: { ...r.ps1, shell: 'powershell', args: ['-Ref', 'v' + version] } }];
  }
  return [{ script: { ...r.sh, shell: 'sh', args: ['--ref', 'v' + version] } }, { pathAdd: path.join(ctx.home, '.local', 'bin') }];
}

const ALL = ['windows', 'macos', 'linux'];
const installer = route({ os: ALL, owner: 'gjc-installer', pin: 'table', permissions: ['network', 'write-home', 'path'], installRoot: '~/.local/bin/gjc or %LOCALAPPDATA%\\gjc\\gjc.exe, for this user', integrity: 'sha256 of the tagged installer; the installer checks the release binary against gajae-release-binaries.sha256', source: SOURCES.install, plan: installSteps });

export const adapters = [
  lifecycleAdapter({
    id: 'gajae-code',
    commands: ['gjc'],
    parseVersion,
    detect,
    sources: Object.values(SOURCES),
    defaultVersion: '0.19.3',
    operations: {
      install: installer,
      update: installer,
      configure: notApplicable('~/.gjc settings and skills are profile data, which load restores', SOURCES.readme),
      repair: unsupported('gajae-code documents no repair; reinstall the pinned release', SOURCES.install),
      auth: userAuth({ instruction: 'run /login inside a gjc session yourself, or gjc setup provider for a key-based plan; agenv copies no credential', source: SOURCES.readme }),
      service: unsupported('gjc daemon is an optional notification poller the person configures; agenv registers no service for it', SOURCES.readme),
      uninstall: unsupported('gajae-code documents no uninstall', SOURCES.install),
    },
  }),
];
