// Agent side of the edge cache capability (docs/CDN_CACHING.md section 7): the real connectWs echoes cache_head in
// its hello only when the edge's welcome offers it, and adds cache metadata to res_start only for requests the edge
// marked cache: 1. Loopback only; agent env is set before the dynamic import (node --test isolates each file).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { randomBytes } from 'node:crypto';
import { WebSocketServer } from 'ws';

const listen = (server) => new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(server.address().port)));

test('real agent: cache_head echoed only when offered; cache metadata only for cache: 1 requests, validated on the raw head', async (t) => {
  const origin = http.createServer((req, res) => {
    req.resume();
    if (req.url === '/cookie') res.setHeader('set-cookie', 'sid=1');
    if (req.url === '/loc') { res.setHeader('location', ['/x', '/y']); res.setHeader('content-location', '/z'); }
    res.writeHead(200, { 'cache-control': 's-maxage=60', 'content-type': 'text/plain', 'content-length': 2 });
    res.end('ok');
  });
  const originPort = await listen(origin);
  const wss = new WebSocketServer({ port: 0, host: '127.0.0.1', path: '/_fastdog/tunnel' });
  await new Promise((resolve) => wss.once('listening', resolve));
  process.env.EDGE_WS_URL = `ws://127.0.0.1:${wss.address().port}/_fastdog/tunnel`;
  process.env.AGENT_LOCAL_UPSTREAM = `http://127.0.0.1:${originPort}`;
  process.env.AGENT_TOKEN = `fake-test-only-${randomBytes(16).toString('hex')}`;
  const { connectWs } = await import('../src/index.js');
  const sockets = [];
  t.after(async () => {
    for (const ws of sockets) ws.terminate();
    origin.closeAllConnections?.();
    await Promise.all([origin, wss].map((s) => new Promise((resolve) => s.close(resolve))));
  });

  async function session(caps) {
    const frames = [];
    const connected = new Promise((resolve) => wss.once('connection', (ws) => {
      sockets.push(ws);
      ws.on('message', (data, isBinary) => { if (!isBinary) frames.push(JSON.parse(String(data))); });
      ws.send(JSON.stringify({ type: 'welcome', agentId: 'agent-cache', protocol: 'fastdog-tunnel-v0', caps }));
      resolve(ws);
    }));
    const closed = connectWs('agent-cache', () => {});
    const ws = await connected;
    const until = async (check) => { for (const end = Date.now() + 5000; !check();) { if (Date.now() > end) throw new Error('timeout'); await new Promise((r) => setTimeout(r, 5)); } };
    await until(() => frames.some((f) => f.type === 'hello'));
    return { ws, frames, until, closed };
  }

  const askOn = async (sess, sid, path, cache) => {
    sess.ws.send(JSON.stringify({ type: 'req_start', sid, method: 'POST', path, headers: { host: 'c.example.test' }, ...(cache ? { cache: 1 } : {}) }));
    sess.ws.send(JSON.stringify({ type: 'req_end', sid }));
    await sess.until(() => sess.frames.some((f) => f.type === 'res_start' && f.sid === sid));
    return sess.frames.find((f) => f.type === 'res_start' && f.sid === sid);
  };
  const plain = await session(['stream']);
  assert.deepEqual(plain.frames.find((f) => f.type === 'hello').caps, ['stream']);
  const plainLoc = await askOn(plain, 1, '/loc');
  assert.equal('rawHeaderLists' in plainLoc, false, 'no rawHeaderLists without cache_head');
  assert.equal(plainLoc.headers.location, '/x');
  plain.ws.terminate();
  await plain.closed;

  const s = await session(['stream', 'cache_head']);
  assert.deepEqual(s.frames.find((f) => f.type === 'hello').caps, ['stream', 'cache_head']);
  const ask = async (sid, path, cache) => {
    s.ws.send(JSON.stringify({ type: 'req_start', sid, method: 'GET', path, headers: { host: 'c.example.test' }, ...(cache ? { cache: 1 } : {}) }));
    s.ws.send(JSON.stringify({ type: 'req_end', sid }));
    await s.until(() => s.frames.some((f) => f.type === 'res_start' && f.sid === sid));
    return s.frames.find((f) => f.type === 'res_start' && f.sid === sid);
  };
  const marked = await ask(1, '/a', true);
  assert.equal(marked.cache.v, 1);
  assert.equal(marked.cache.eligible, true);
  assert.deepEqual(marked.cache.fields.map(([n]) => n.toLowerCase()).filter((n) => n !== 'date'), ['cache-control', 'content-type', 'content-length']);
  assert.equal(marked.headers['cache-control'], 's-maxage=60', 'relayed headers unchanged');
  assert.equal('cache' in await ask(2, '/b', false), false, 'unmarked requests carry no cache metadata');
  assert.deepEqual((await ask(3, '/cookie', true)).cache, { v: 1, eligible: false, reason: 'set_cookie', rawHeaderValidated: 1 });
  // cache_head socket: every Location / Content-Location value travels as ordered rawHeaderLists pairs (any request,
  // not only cache: 1); the relayed headers are unchanged; a head without those fields carries none.
  const loc = await askOn(s, 4, '/loc');
  assert.deepEqual(loc.rawHeaderLists, [['location', '/x'], ['location', '/y'], ['content-location', '/z']]);
  assert.equal(loc.headers.location, '/x', 'relayed headers unchanged');
  assert.equal('rawHeaderLists' in await askOn(s, 5, '/b'), false);
});

test('locationHeaderLists: ordered [name, value] pairs in rawHeaders order, lowercased names, strings only, 64 in total', async () => {
  const { locationHeaderLists, RAW_HEADER_LIST_MAX } = await import('../src/index.js');
  assert.equal(RAW_HEADER_LIST_MAX, 64);
  assert.equal(locationHeaderLists(['Content-Type', 'text/plain']), undefined);
  assert.equal(locationHeaderLists(undefined), undefined);
  // Interleaving is kept exactly as the origin sent the fields.
  assert.deepEqual(locationHeaderLists(['Content-Location', '/first', 'Location', '/a', 'X-Location', '/d', 'LOCATION', '/b',
    'content-location', '/c', 'location', 7]),
  [['content-location', '/first'], ['location', '/a'], ['location', '/b'], ['content-location', '/c']]);
  // The cap counts pairs across both fields.
  const many = Array.from({ length: RAW_HEADER_LIST_MAX + 10 }, (_, i) => [i % 2 ? 'Location' : 'Content-Location', `/p${i}`]).flat();
  const pairs = locationHeaderLists(many);
  assert.equal(pairs.length, RAW_HEADER_LIST_MAX);
  assert.deepEqual(pairs[0], ['content-location', '/p0']);
  assert.deepEqual(pairs[63], ['location', '/p63']);
});
