import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { logonDefinition, profileAutostart } from '../src/autostart.mjs';
import { loadSupport } from '../src/inventory.mjs';
import { applyLoad, planLoad } from '../src/load.mjs';

const profile = JSON.parse(readFileSync(new URL('fixtures/profile/manifest.json', import.meta.url))).autostart;
const cpa = JSON.parse(readFileSync(new URL('../manifest.json', import.meta.url))).tasks.cliProxyApi;
const sid = 'S-1-5-21-1-2-3-1001';
const missing = { sid, xml: null, owned: false, matches: false };
const current = { sid, xml: 'installed', owned: true, matches: true };

function world(t, seed = missing) {
  const home = mkdtempSync(path.join(os.tmpdir(), 'agenv-autostart-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const writes = [];
  const probes = [];
  const answers = {
    ima2: { status: 'satisfied', stdout: { text: 'pong' } },
    bsk: { status: 'satisfied', stdout: { text: '{"daemon_version":"1.0.0"}' } },
    tailscale: { status: 'satisfied', stdout: { text: '{"BackendState":"Running"}' } },
  };
  let observed = seed;
  const scheduler = {
    async read(name, xml) {
      assert.equal(name, 'agenv-ima2');
      assert.match(xml, /<LogonTrigger>/);
      return observed;
    },
    async register(name, bytes) {
      writes.push([name, bytes]);
      observed = current;
    },
  };
  const run = async (argv, ctx, { timeoutMs }) => {
    assert.equal(timeoutMs, 10_000);
    probes.push(argv);
    return answers[argv[0]];
  };
  const ctx = { home, platform: 'win32' };
  const startup = profileAutostart({ autostart: profile }, ctx, { scheduler, run });
  const plan = async () => planLoad({ dataRoot: home, profile: {}, ...ctx, support: loadSupport(), autostart: await startup.plan() });
  const apply = (planned, approval = planned.digest) => applyLoad({ planned, approval, stateRoot: home, adapters: { autostart: startup.adapter } });
  return { startup, plan, apply, writes, probes, answers, set: (entry) => { observed = entry; } };
}

test('Windows load previews only the owned logon task and applies it only with the plan digest', async (t) => {
  const w = world(t);
  const planned = await w.plan();
  assert.deepEqual(planned.plan.actions.map(({ action, requires }) => [action.inputs.taskName, requires]), [['agenv-ima2', 'consent']]);
  assert.equal(w.writes.length, 0);
  await assert.rejects(w.apply(planned, 'stale'), /approval does not name/);
  assert.equal(w.writes.length, 0);
  assert.equal((await w.apply(planned)).results[0].status, 'changed');
  assert.deepEqual(w.writes, [['agenv-ima2', logonDefinition('ima2', sid).bytes]]);
  assert.equal((await w.plan()).plan.actions.length, 0);
  assert.deepEqual(w.probes, []);
});

test('owned task drift is repairable, but a foreign registration or intervening edit is not overwritten', async (t) => {
  const w = world(t, { ...current, matches: false });
  const planned = await w.plan();
  w.set({ ...current, xml: 'edited after preview', matches: false });
  assert.equal((await w.apply(planned)).results[0].status, 'conflict');
  assert.deepEqual(w.writes, []);
  assert.equal((await w.apply(await w.plan())).results[0].status, 'changed');
  w.set({ ...current, xml: 'foreign', owned: false, matches: false });
  const foreign = await w.plan();
  assert.equal(foreign.plan.actions[0].requires, 'blocked');
  assert.equal((await w.apply(foreign)).results[0].status, 'conflict');
  assert.equal(w.writes.length, 1);
});

test('the shared Windows definition binds the user, delays logon and inherits the CPA failure restart', () => {
  const { text, bytes } = logonDefinition('ima2', sid);
  assert.deepEqual([...bytes.subarray(0, 2)], [0xff, 0xfe]);
  assert.equal(text.match(new RegExp('<UserId>' + sid + '</UserId>', 'g')).length, 2);
  assert.match(text, /<Delay>PT1M<\/Delay>/);
  assert.match(text, /<LogonType>InteractiveToken<\/LogonType>.*<RunLevel>LeastPrivilege<\/RunLevel>/);
  assert.ok(text.includes('<RestartOnFailure><Interval>' + cpa.restartInterval + '</Interval><Count>' + cpa.restartCount + '</Count></RestartOnFailure>'));
  assert.match(text, /<Hidden>true<\/Hidden>/);
  assert.match(text, /<MultipleInstancesPolicy>IgnoreNew<\/MultipleInstancesPolicy>/);
  assert.match(text, /conhost\.exe<\/Command><Arguments>--headless /);
  assert.match(Buffer.from(text.match(/-EncodedCommand (\w+)<\/Arguments>/)[1], 'base64').toString('utf16le'), /Get-Command ima2 .* & \$cli\.Source start;/);
});

test('live verification checks logon parity and the three commands independently, without writes', async (t) => {
  const w = world(t, current);
  assert.deepEqual((await w.startup.verify()).map((c) => c.ok), [true, true, true, true]);
  assert.deepEqual(w.probes, [['ima2', 'ping'], ['bsk', 'status', '--json'], ['tailscale', 'status', '--json']]);
  w.set(missing);
  w.answers.ima2 = { status: 'failed', timedOut: true };
  w.answers.bsk.stdout.text = '{"browsers":[]}';
  w.answers.tailscale.stdout.text = '{"BackendState":"Stopped"}';
  assert.deepEqual((await w.startup.verify()).map((c) => c.ok), [false, false, false, false]);
  assert.deepEqual(w.writes, []);
});

test('POSIX and undeclared profiles are no-ops; native mode never opens the scheduler', async () => {
  const no = () => assert.fail('unexpected scheduler or probe call');
  const scheduler = { read: no, register: no };
  for (const [p, platform] of [[{ autostart: profile }, 'linux'], [{}, 'win32']]) {
    const a = profileAutostart(p, { platform }, { scheduler, run: no });
    assert.deepEqual((await a.plan()).desired, []);
    assert.deepEqual(await a.verify(), []);
  }
  const native = profileAutostart({ autostart: { ima2: 'native' } }, { platform: 'win32' }, { scheduler, run: async () => ({ status: 'satisfied', stdout: { text: 'pong' } }) });
  assert.deepEqual((await native.plan()).desired, []);
  assert.deepEqual(await native.verify(), [{ ok: true, label: 'ima2 ping responds' }]);
});
