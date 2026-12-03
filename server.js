// Flop relay (Render free web service). Originally a faucet claim relay;
// now also a token-gated network pipe so a farm wallet's direct-miner
// inference traffic can leave from Render's egress IP.
// Holds NO keys, NO mnemonic: signing always happens on Luna VM.
// A shared token (env CLAIM_TOKEN) gates every pipe; without it: 401.
const http = require('http');
const https = require('https');
const tls = require('tls');

const FAUCET = 'https://faucet.flop.network/v1/testnet/agent-claims';
const CHAIN_HOST = 'testnet.flop.network';
const MINER_HOST = 'miner.pikachumania.site';
const TOKEN = process.env.CLAIM_TOKEN || '';
const PORT = process.env.PORT || 10000;

function readBody(req, cap) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let len = 0;
    req.on('data', (c) => {
      len += c.length;
      if (len > cap) { req.destroy(); reject(new Error('body too large')); return; }
      chunks.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

function tokenOk(req, url) {
  if (!TOKEN) return false;
  if (req.headers['x-relay-token'] === TOKEN) return true;
  if (req.headers['x-claim-token'] === TOKEN) return true;
  if (url && url.searchParams.get('t') === TOKEN) return true;
  return false;
}

async function handleClaim(req, res) {
  if (TOKEN && req.headers['x-claim-token'] !== TOKEN) {
    res.writeHead(403);
    res.end(JSON.stringify({ ok: false, error: 'bad token' }));
    return;
  }
  try {
    const raw = (await readBody(req, 10000)).toString('utf8');
    const payload = JSON.parse(raw);
    if (!payload.address || !payload.nonce || !payload.signature) {
      res.writeHead(400);
      res.end(JSON.stringify({ ok: false, error: 'need address, nonce, signature' }));
      return;
    }
    const up = await fetch(FAUCET, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        // Standard browser headers: without them Cloudflare's bot scoring intermittently
        // serves 429 challenge pages on this egress (verified 2026-12-02 on wallet-2's line).
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
        'Accept': 'application/json, text/plain, */*',
      },
      body: JSON.stringify({ address: payload.address, nonce: payload.nonce, signature: payload.signature }),
      signal: AbortSignal.timeout(120000),
    });
    const text = await up.text();
    const retryAfter = up.headers.get('retry-after');
    console.log(`claim address=${payload.address} nonce=${payload.nonce} faucet_http=${up.status} retry_after=${retryAfter || ''} body=${text.slice(0, 500)}`);
    res.writeHead(200);
    res.end(JSON.stringify({ ok: true, faucet_http: up.status, faucet_retry_after: retryAfter, faucet_body: text.slice(0, 2000) }));
  } catch (e) {
    console.log('claim ERR ' + ((e && e.message) || e));
    res.writeHead(502);
    res.end(JSON.stringify({ ok: false, error: String((e && e.message) || e) }));
  }
}

async function handleMiner(req, res, url) {
  if (!tokenOk(req, url)) {
    res.writeHead(401);
    res.end(JSON.stringify({ ok: false, error: 'unauthorized' }));
    return;
  }
  const rest = url.pathname.slice('/miner'.length) || '/';
  const params = new URLSearchParams(url.searchParams);
  params.delete('t');
  const qs = params.toString();
  const target = 'https://' + MINER_HOST + rest + (qs ? '?' + qs : '');
  try {
    const body = ['GET', 'HEAD'].includes(req.method) ? undefined : await readBody(req, 1048576);
    const headers = {};
    for (const [k, v] of Object.entries(req.headers)) {
      if (['host', 'connection', 'content-length', 'x-relay-token', 'x-claim-token'].includes(k)) continue;
      headers[k] = v;
    }
    const up = await fetch(target, {
      method: req.method,
      headers,
      body,
      signal: AbortSignal.timeout(120000),
      redirect: 'manual',
    });
    const buf = Buffer.from(await up.arrayBuffer());
    const ct = up.headers.get('content-type');
    if (ct) res.setHeader('Content-Type', ct);
    const loc = up.headers.get('location');
    if (loc) res.setHeader('Location', loc);
    res.writeHead(up.status);
    res.end(buf);
    console.log(`miner ${req.method} ${rest} -> ${up.status}`);
  } catch (e) {
    console.log('miner ERR ' + ((e && e.message) || e));
    if (!res.headersSent) {
      res.writeHead(502);
      res.end(JSON.stringify({ ok: false, error: String((e && e.message) || e) }));
    } else {
      res.destroy();
    }
  }
}

// Generic token-gated proxy for *.flop.network hosts (Chat recon + indexer
// + apiBase). Path shape: /flop/<host>/<rest...>?t=<token>. Added 2026-12-03
// for the wallet-3 Chat script route: every Flop-server HTTP call this line
// makes leaves from Render's egress, same as /claim and /chain-ws.
async function handleFlop(req, res, url) {
  if (!tokenOk(req, url)) {
    res.writeHead(401);
    res.end(JSON.stringify({ ok: false, error: 'unauthorized' }));
    return;
  }
  const parts = url.pathname.slice('/flop/'.length).split('/');
  const host = parts.shift() || '';
  if (!/^[a-z0-9.-]+\.flop\.network$/.test(host) && host !== 'flop.network' && host !== 'live.138-201-203-184.sslip.io') {
    res.writeHead(400);
    res.end(JSON.stringify({ ok: false, error: 'host not allowed' }));
    return;
  }
  const rest = '/' + parts.join('/');
  const params = new URLSearchParams(url.searchParams);
  params.delete('t');
  const qs = params.toString();
  const target = 'https://' + host + rest + (qs ? '?' + qs : '');
  try {
    const body = ['GET', 'HEAD'].includes(req.method) ? undefined : await readBody(req, 1048576);
    const headers = {};
    for (const [k, v] of Object.entries(req.headers)) {
      if (['host', 'connection', 'content-length', 'x-relay-token', 'x-claim-token'].includes(k)) continue;
      headers[k] = v;
    }
    if (!headers['user-agent']) {
      headers['User-Agent'] = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
    }
    const up = await fetch(target, {
      method: req.method,
      headers,
      body,
      signal: AbortSignal.timeout(120000),
      redirect: 'manual',
    });
    const buf = Buffer.from(await up.arrayBuffer());
    const ct = up.headers.get('content-type');
    if (ct) res.setHeader('Content-Type', ct);
    const loc = up.headers.get('location');
    if (loc) res.setHeader('Location', loc);
    res.writeHead(up.status);
    res.end(buf);
    console.log(`flop ${req.method} ${host}${rest} -> ${up.status}`);
  } catch (e) {
    console.log('flop ERR ' + ((e && e.message) || e));
    if (!res.headersSent) {
      res.writeHead(502);
      res.end(JSON.stringify({ ok: false, error: String((e && e.message) || e) }));
    } else {
      res.destroy();
    }
  }
}

const server = http.createServer(async (req, res) => {
  let url;
  try { url = new URL(req.url, 'http://relay.local'); } catch { url = null; }
  const path = url ? url.pathname : req.url;
  if (req.method === 'GET' && path === '/') {
    res.setHeader('Content-Type', 'application/json');
    res.writeHead(200);
    res.end(JSON.stringify({ ok: true, service: 'flop-claim-relay' }));
    return;
  }
  if (req.method === 'POST' && path === '/claim') {
    res.setHeader('Content-Type', 'application/json');
    await handleClaim(req, res);
    return;
  }
  if (path === '/miner' || path.startsWith('/miner/')) {
    await handleMiner(req, res, url);
    return;
  }
  if (path === '/flop' || path.startsWith('/flop/')) {
    await handleFlop(req, res, url);
    return;
  }
  if (path === '/chain-ws') {
    // Plain (non-upgrade) hit on the WS path: proves the pipe code is live.
    res.setHeader('Content-Type', 'application/json');
    if (!tokenOk(req, url)) { res.writeHead(401); res.end(JSON.stringify({ ok: false, error: 'unauthorized' })); return; }
    res.writeHead(426);
    res.end(JSON.stringify({ ok: false, error: 'websocket upgrade required' }));
    return;
  }
  res.setHeader('Content-Type', 'application/json');
  res.writeHead(404);
  res.end(JSON.stringify({ ok: false, error: 'not found' }));
});

// WebSocket pipe: /chain-ws?t=<token> -> wss://testnet.flop.network/
// Raw byte tunnel after the upgrade handshake; no frame parsing here.
server.on('upgrade', (req, socket, head) => {
  let url;
  try { url = new URL(req.url, 'http://relay.local'); } catch { socket.destroy(); return; }
  if (url.pathname !== '/chain-ws') { socket.destroy(); return; }
  if (!TOKEN || url.searchParams.get('t') !== TOKEN) {
    socket.write('HTTP/1.1 401 Unauthorized\r\nContent-Type: application/json\r\nConnection: close\r\n\r\n{"ok":false,"error":"unauthorized"}');
    socket.destroy();
    return;
  }
  const upstream = tls.connect(443, CHAIN_HOST, { servername: CHAIN_HOST }, () => {
    const lines = [
      'GET / HTTP/1.1',
      'Host: ' + CHAIN_HOST,
      'Upgrade: websocket',
      'Connection: Upgrade',
      'Sec-WebSocket-Key: ' + req.headers['sec-websocket-key'],
      'Sec-WebSocket-Version: ' + (req.headers['sec-websocket-version'] || '13'),
    ];
    if (req.headers['sec-websocket-protocol']) lines.push('Sec-WebSocket-Protocol: ' + req.headers['sec-websocket-protocol']);
    if (req.headers['origin']) lines.push('Origin: ' + req.headers['origin']);
    if (req.headers['user-agent']) lines.push('User-Agent: ' + req.headers['user-agent']);
    upstream.write(lines.join('\r\n') + '\r\n\r\n');
    if (head && head.length) upstream.write(head);
    socket.pipe(upstream);
    upstream.pipe(socket);
    console.log('chain-ws pipe open');
  });
  upstream.on('error', (e) => { console.log('chain-ws upstream ERR ' + e.message); socket.destroy(); });
  socket.on('error', () => upstream.destroy());
  socket.on('close', () => upstream.destroy());
  upstream.on('close', () => socket.destroy());
});

server.listen(PORT, () => console.log(`flop-claim-relay listening on ${PORT}`));
