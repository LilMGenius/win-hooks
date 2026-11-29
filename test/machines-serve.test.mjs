import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { clientAddress, inSubnet, lanCandidates, parseCidr, parseIPv4 } from '../src/machines/subnet.mjs';
import { startBootstrapServer } from '../src/machines/bootstrap-server.mjs';

// The bootstrap server hands one script to a machine on the same network for a bounded time. Every address below is invented
// (the reserved documentation ranges and loopback), so no test depends on the network it runs on.
const get = (port, path, host = '127.0.0.1') => new Promise((resolve, reject) => {
  http.get({ host, port, path, agent: false }, (res) => {
    let text = '';
    res.on('data', (c) => (text += c));
    res.on('end', () => resolve({ status: res.statusCode, text, type: res.headers['content-type'], cache: res.headers['cache-control'] }));
  }).on('error', reject);
});

test('an address is in a subnet only when the network bits match, and a dual-stack client address is unwrapped first', () => {
  const lan = { address: '192.0.2.5', netmask: '255.255.255.0' };
  assert.equal(inSubnet('192.0.2.77', lan), true);
  assert.equal(inSubnet('192.0.3.77', lan), false);
  assert.equal(inSubnet(clientAddress('::ffff:192.0.2.77'), lan), true);
  assert.equal(inSubnet('not an address', lan), false);
  assert.equal(parseIPv4('256.1.1.1'), null);
  const shared = parseCidr('100.64.0.0/10');
  assert.equal(inSubnet('100.100.1.1', shared), true);
  assert.equal(inSubnet('100.128.0.1', shared), false);
  assert.equal(parseCidr('100.64.0.0/33'), null);
  assert.equal(parseCidr('100.64.0.0'), null);
});

test('only a private address on a real network card is offered as where to listen', () => {
  const card = (address, netmask = '255.255.255.0', internal = false, family = 'IPv4') => [{ address, netmask, family, internal }];
  const found = lanCandidates({
    Loopback: card('127.0.0.1', '255.0.0.0', true),
    'Wi-Fi': card('192.168.77.10'),
    'vEthernet (WSL)': card('172.20.0.1', '255.255.240.0'),
    'Local Area Connection': card('203.0.113.9'),
    'Link local': card('169.254.1.1', '255.255.0.0'),
    Ethernet: [...card('fe80::1', 'ffff:ffff:ffff:ffff::', false, 'IPv6'), ...card('10.1.2.3', '255.0.0.0')],
  });
  assert.deepEqual(found.map((c) => c.address), ['192.168.77.10', '10.1.2.3']);
});

test('the server hands the script to its own subnet, refuses another with nothing, and 404s any other path', async (t) => {
  const served = [];
  const s = await startBootstrapServer({ body: 'the script\n', host: '127.0.0.1', subnets: [{ address: '127.0.0.1', netmask: '255.0.0.0' }], ttlMs: 60_000, log: (e) => served.push(e) });
  t.after(() => s.close('test over'));
  const ok = await get(s.port, '/' + s.token);
  assert.deepEqual([ok.status, ok.text, ok.type, ok.cache], [200, 'the script\n', 'text/plain; charset=utf-8', 'no-store']);
  assert.equal((await get(s.port, '/')).status, 404);
  assert.equal((await get(s.port, '/' + s.token + 'x')).status, 404);
  const outside = await startBootstrapServer({ body: 'the script\n', host: '127.0.0.1', subnets: [{ address: '192.0.2.5', netmask: '255.255.255.0' }], ttlMs: 60_000, log: (e) => served.push(e) });
  t.after(() => outside.close('test over'));
  const refused = await get(outside.port, '/' + outside.token);
  assert.deepEqual([refused.status, refused.text], [403, '']);
  assert.ok(served.every((e) => !JSON.stringify(e).includes(s.token) && !JSON.stringify(e).includes(outside.token)), 'the token is never logged');
  assert.deepEqual(served.map((e) => e.status), [200, 404, 404, 403]);
});

test('the server closes itself when its time is up and the port stops answering', async () => {
  const s = await startBootstrapServer({ body: 'x', host: '127.0.0.1', subnets: [{ address: '127.0.0.1', netmask: '255.0.0.0' }], ttlMs: 300 });
  assert.equal((await get(s.port, '/' + s.token)).status, 200);
  const end = await s.done;
  assert.equal(end.reason, 'expired');
  await assert.rejects(get(s.port, '/' + s.token), { code: 'ECONNREFUSED' });
});

test('--once closes the server after the first successful hand-over, not after a refusal', async () => {
  const s = await startBootstrapServer({ body: 'x', host: '127.0.0.1', subnets: [{ address: '127.0.0.1', netmask: '255.0.0.0' }], ttlMs: 60_000, once: true });
  assert.equal((await get(s.port, '/wrong')).status, 404);
  assert.equal((await get(s.port, '/' + s.token)).status, 200);
  assert.deepEqual(await s.done, { reason: 'served', served: 1 });
});

