import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRegistry, defineAdapter } from '../src/adapters.mjs';
import { parityLedger } from '../src/profiles/parity.mjs';

const registry = createRegistry([defineAdapter({ id: 'tool', detect: async () => ({ id: 'tool', installed: false }) })]);
const table = { tool: { files: [{ repo: 'configs/tool/settings.json', live: '{HOME}/.tool.json' }], dirs: [], derived: [{ repo: 'configs/tool/launcher.vbs', reason: 'the service operation writes its own launcher' }] } };

// A file the personal repository kept but that an adapter makes again on the target machine (a
// launcher naming the source machine's paths) is derived, with the reason, never a missing file.
test('a derived file is classified with its reason, and a declared file the snapshot lacks says how to add it', () => {
  const L = parityLedger({ personal: ['configs/tool/launcher.vbs', 'configs/tool/settings.json'], snapshot: [], registry, table });
  const by = Object.fromEntries(L.rows.map((r) => [r.path, r]));
  assert.deepEqual([by['configs/tool/launcher.vbs'].status, by['configs/tool/launcher.vbs'].reason], ['derived', 'the service operation writes its own launcher']);
  assert.equal(by['configs/tool/settings.json'].status, 'missing');
  assert.match(by['configs/tool/settings.json'].gap, /the snapshot does not hold it.*agenv save --select tool/);
  assert.deepEqual(L.totals, { reproduced: 0, excluded: 0, derived: 1, missing: 1 });
});
