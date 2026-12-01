'use strict';

/**
 * Same-origin proxy to the data generator for the paths the browser talks to
 * it on: /api/live/*, /api/control/* and the /ws live channel.
 *
 * The browser only ever talks to this server, which adds GENERATOR_TOKEN on the
 * way through, so the token never reaches a browser and the generator can stay
 * closed to everyone else. Streams in both directions, so mount it before any
 * body parser.
 */

const http = require('http');
const https = require('https');
const net = require('net');
const tls = require('tls');

// Hop-by-hop headers are per connection; the credential headers are replaced.
const DROP = new Set([
  'connection', 'keep-alive', 'proxy-authenticate', 'proxy-authorization', 'te', 'trailer',
  'transfer-encoding', 'upgrade', 'host', 'authorization', 'cookie', 'x-generator-token',
]);

function createGeneratorProxy({ baseUrl, token = '', timeoutMs = 30000 }) {
  const target = new URL(baseUrl);
  const secure = target.protocol === 'https:';
  const client = secure ? https : http;
  const port = Number(target.port || (secure ? 443 : 80));
  const basePath = target.pathname.replace(/\/+$/, '');
  const agent = new client.Agent({ keepAlive: true, maxSockets: 64 });

  function headersFor(req) {
    const headers = {};
    for (const [k, v] of Object.entries(req.headers)) {
      if (!DROP.has(k)) headers[k] = v;
    }
    headers.host = target.host;
    headers['x-forwarded-proto'] = req.protocol || 'https';
    headers['x-forwarded-for'] = [req.headers['x-forwarded-for'], req.socket.remoteAddress]
      .filter(Boolean).join(', ');
    if (token) headers.authorization = `Bearer ${token}`;
    return headers;
  }

  /** Express middleware for the HTTP paths. */
  function middleware(req, res) {
    const upstream = client.request({
      protocol: target.protocol,
      hostname: target.hostname,
      port,
      method: req.method,
      path: basePath + req.originalUrl,
      headers: headersFor(req),
      agent,
      timeout: timeoutMs,
    }, (up) => {
      const headers = { ...up.headers };
      for (const h of DROP) delete headers[h];
      res.writeHead(up.statusCode, headers);
      up.pipe(res);
    });
    upstream.on('timeout', () => upstream.destroy(new Error('generator timeout')));
    upstream.on('error', (err) => {
      console.error(`Warning: ${req.method} ${req.originalUrl} -> generator: ${err.message}`);
      if (res.headersSent) return res.destroy();
      return res.status(502).json({ error: 'Generator unreachable' });
    });
    req.pipe(upstream);
  }

  /** server.on('upgrade') handler: replays the upgrade and splices the sockets. */
  function upgrade(req, socket, head) {
    const upstream = secure
      ? tls.connect({ host: target.hostname, port, servername: target.hostname })
      : net.connect({ host: target.hostname, port });

    upstream.once(secure ? 'secureConnect' : 'connect', () => {
      const headers = headersFor(req);
      headers.connection = 'Upgrade';
      headers.upgrade = req.headers.upgrade || 'websocket';
      const lines = [`GET ${basePath}${req.url} HTTP/1.1`];
      for (const [k, v] of Object.entries(headers)) {
        for (const value of [].concat(v)) lines.push(`${k}: ${value}`);
      }
      upstream.write(`${lines.join('\r\n')}\r\n\r\n`);
      if (head && head.length) upstream.write(head);
      upstream.pipe(socket);
      socket.pipe(upstream);
    });

    const close = (err) => {
      if (err) console.error(`Warning: ws ${req.url}: ${err.message}`);
      socket.destroy();
      upstream.destroy();
    };
    upstream.on('error', close);
    socket.on('error', close);
    upstream.on('end', () => socket.end());
    socket.on('end', () => upstream.end());
  }

  return { middleware, upgrade, target: `${target.origin}${basePath}` };
}

module.exports = { createGeneratorProxy };
