// The one-script bootstrap server: hands a script to a machine on the same network for a bounded time and then is gone.
// It answers only addresses inside the subnets it was given, only at a random path, and writes one JSON line per request
// without the path's token. It replaces the throwaway static server a person would otherwise write to pass a setup script to a new computer.
import http from 'node:http';
import { randomBytes } from 'node:crypto';
import { clientAddress, inSubnet } from './subnet.mjs';

// ttlMs is the whole life of the server; once ends it after the first hand-over. close(reason) ends it by hand.
export function startBootstrapServer({ body, host, port = 0, subnets, ttlMs, once = false, token = randomBytes(12).toString('hex'), log = () => {} }) {
  let served = 0;
  let finish;
  const done = new Promise((resolve) => { finish = resolve; });
  let closed = false;
  let timer;
  const server = http.createServer((req, res) => {
    const remote = clientAddress(req.socket.remoteAddress);
    const reply = (status, text = '', headers = {}) => {
      log({ at: new Date().toISOString(), remote, method: req.method, status });
      res.writeHead(status, headers);
      res.end(text);
    };
    if (!subnets.some((s) => inSubnet(remote, s))) return reply(403);
    if (req.method !== 'GET') return reply(405);
    if (req.url !== '/' + token) return reply(404);
    served++;
    reply(200, body, { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store' });
    if (once) setImmediate(() => close('served'));
  });
  function close(reason) {
    if (closed) return;
    closed = true;
    clearTimeout(timer);
    server.close(() => finish({ reason, served }));
    server.closeAllConnections();
  }
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, host, () => {
      timer = setTimeout(() => close('expired'), ttlMs);
      resolve({ port: server.address().port, token, endsAt: Date.now() + ttlMs, done, close });
    });
  });
}
