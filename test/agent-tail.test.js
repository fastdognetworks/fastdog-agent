// AGENT_TAIL live request tail (docs/CLI_TAIL.md): formatter units, sink isolation (drop on backpressure, never
// throw), header ignorance, the v0/v1 hook points, and an end-to-end agent run on loopback proving the flag-off
// output is exactly the pre-change output. Synthetic hostnames and tokens only.
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { Writable } from 'node:stream';
import { WebSocketServer } from 'ws';
import {
  createTail, formatTailBanner, formatTailLine, tailEnabled, tailPath, tailSize, tailStatus, TAIL_LINE_MAX, TAIL_PATH_MAX, TAIL_QUEUE_MAX,
} from '../src/tail.js';

// The v0 path fetches the module's configured upstream: pin it to a loopback origin before the agent loads.
let v0Handler = (req, res) => res.end('ok');
const v0Origin = http.createServer((req, res) => v0Handler(req, res));
await new Promise((r) => v0Origin.listen(0, '127.0.0.1', r));
v0Origin.unref();
process.env.AGENT_LOCAL_UPSTREAM = `http://127.0.0.1:${v0Origin.address().port}`;
const { createStreamHandler, handleFrame, tailTarget, tailLabel } = await import('../src/index.js');

const NOW = new Date('2026-12-05T20:41:12.913Z');
const LINE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z [!-~]+ \/[!-~]* (?:\d{3}|-) \d+ms \d+(?:\.\d)?(?:B|KiB)\n$/;

function memorySink() {
  const sink = new Writable({ write(chunk, _enc, cb) { sink.lines.push(String(chunk)); cb(); } });
  sink.lines = [];
  return sink;
}

// record() only queues; the sink is written on a later event-loop turn.
const flush = () => new Promise((r) => setImmediate(r));

async function until(check, ms = 5000) {
  for (const end = Date.now() + ms; !check();) {
    if (Date.now() > end) throw new Error('condition timed out');
    await new Promise((r) => setTimeout(r, 5));
  }
}

// Counts performance.now() calls: the hooks' timing capture is the first per-request tail state.
function countTiming() {
  // Node 18 defines now() as a non-writable (but configurable) property: shadow it on the instance, then remove it.
  const original = performance.now;
  const counter = { calls: 0, restore: () => { delete performance.now; } };
  Object.defineProperty(performance, 'now', { configurable: true, writable: true,
    value: function now() { counter.calls += 1; return original.call(this); } });
  return counter;
}

async function origin(handler) {
  const server = http.createServer(handler);
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  return { server, url: `http://127.0.0.1:${server.address().port}`, close: () => { server.closeAllConnections(); server.close(); } };
}

describe('formatter', () => {
  test('flag parsing: only the exact value 1 enables', () => {
    assert.equal(tailEnabled({ AGENT_TAIL: '1' }), true);
    for (const v of [undefined, '', '0', 'true', 'yes', ' 1', '1 ', '01']) assert.equal(tailEnabled({ AGENT_TAIL: v }), false, String(v));
  });

  test('design examples', () => {
    assert.equal(formatTailLine('GET', '/healthz', 200, 3.2, 128, NOW), '2026-12-05T20:41:12.913Z GET /healthz 200 3ms 128B\n');
    assert.equal(formatTailLine('POST', '/api/orders', 201, 182, 4300, NOW), '2026-12-05T20:41:12.913Z POST /api/orders 201 182ms 4.2KiB\n');
  });

  test('status - when no response head arrived; invalid values never print', () => {
    for (const v of [undefined, null, 0, 99, 1000, 200.5, '200']) assert.equal(tailStatus(v), '-', String(v));
    assert.match(formatTailLine('GET', '/', undefined, 5, 0, NOW), / GET \/ - 5ms 0B\n$/);
  });

  test('size: B below 1 KiB, KiB with one decimal above', () => {
    assert.equal(tailSize(0), '0B');
    assert.equal(tailSize(1023), '1023B');
    assert.equal(tailSize(1024), '1.0KiB');
    assert.equal(tailSize(1536), '1.5KiB');
    assert.equal(tailSize(-1), '0B');
    assert.equal(tailSize(NaN), '0B');
  });

  test('query string and fragment stripped', () => {
    assert.equal(tailPath('/search?q=secret-term&token=abc'), '/search');
    assert.equal(tailPath('/page#frag'), '/page');
    assert.equal(tailPath('?only=query'), '/');
    assert.equal(tailPath(''), '/');
    assert.equal(tailPath(undefined), '/');
  });

  test('path truncated to 200 characters', () => {
    const p = tailPath('/' + 'a'.repeat(1000));
    assert.equal(p.length, TAIL_PATH_MAX);
  });

  test('control characters, spaces and non-ASCII cannot forge lines or escapes', () => {
    const line = formatTailLine('GET', '/a\r\n2026-01-01T00:00:00.000Z GET /forged 200 1ms 1B\x1b[31m é', 200, 1, 1, NOW);
    assert.equal(line.split('\n').length, 2, 'exactly one line');
    assert.match(line, LINE);
    assert.ok(!line.includes('\x1b'));
    assert.ok(line.includes('/a%0D%0A2026'));
    assert.ok(line.includes('%C3%A9'));
    // An escape is never split by the path cut.
    assert.match(tailPath('/' + 'b'.repeat(198) + '\n'), /^\/b{198}$/);
  });

  test('whole line capped at 512 characters, newline included', () => {
    const line = formatTailLine('X'.repeat(5000), '/' + '\x01'.repeat(5000), 200, 1e15, 1e15, NOW);
    assert.ok(line.length <= TAIL_LINE_MAX, String(line.length));
    assert.ok(line.endsWith('\n'));
    assert.equal(line.split('\n').length, 2);
    assert.ok(Buffer.byteLength(line) <= TAIL_LINE_MAX);
    // An ordinary line is untouched.
    assert.equal(formatTailLine('GET', '/x', 200, 1, 1, NOW).length < TAIL_LINE_MAX, true);
  });

  test('banner: names the hostname, exactly one line, capped, no forgery', () => {
    assert.equal(formatTailBanner('demo.example.test', NOW), '2026-12-05T20:41:12.913Z tail: live requests for demo.example.test\n');
    assert.match(formatTailBanner('', NOW), / tail: live requests for -\n$/);
    assert.match(formatTailBanner(undefined, NOW), / tail: live requests for -\n$/);
    const forged = formatTailBanner('a.example\n2026-01-01T00:00:00.000Z GET /forged 200 1ms 1B\x1b[31m', NOW);
    assert.equal(forged.split('\n').length, 2, 'exactly one line');
    assert.ok(!forged.includes('\x1b'));
    assert.ok(forged.includes('a.example%0A2026'));
    const long = formatTailBanner('b'.repeat(1000), NOW);
    assert.ok(long.length <= TAIL_LINE_MAX, String(long.length));
    assert.equal(long.split('\n').length, 2);
    assert.ok(Buffer.byteLength(long) <= TAIL_LINE_MAX);
  });

  test('createTail is a no-op when off and writes nothing', () => {
    const sink = memorySink();
    const record = createTail({ env: {}, sink });
    assert.equal(record('GET', '/', 200, 1, 1), false);
    assert.deepEqual(sink.lines, []);
    assert.equal(sink.listenerCount('error'), 0, 'off attaches nothing to the sink');
  });

  test('createTail writes one formatted line per record when on, off the calling turn', async () => {
    const sink = memorySink();
    const record = createTail({ env: { AGENT_TAIL: '1' }, sink, clock: () => NOW });
    assert.equal(record('GET', '/healthz?x=1', 200, 3, 128), true);
    assert.deepEqual(sink.lines, [], 'record() never writes on the request path');
    await flush();
    assert.deepEqual(sink.lines, ['2026-12-05T20:41:12.913Z GET /healthz 200 3ms 128B\n']);
  });

  test('label: the banner is queued first and prints even when no request ever completes', async () => {
    const sink = memorySink();
    const record = createTail({ env: { AGENT_TAIL: '1' }, sink, clock: () => NOW, label: 'demo.example.test' });
    assert.deepEqual(sink.lines, [], 'createTail never writes on the calling turn');
    await flush();
    assert.deepEqual(sink.lines, ['2026-12-05T20:41:12.913Z tail: live requests for demo.example.test\n'], 'banner prints with no traffic');
    assert.equal(record('GET', '/healthz', 200, 3, 128), true);
    await flush();
    assert.equal(sink.lines.length, 2);
    assert.match(sink.lines[1], / GET \/healthz 200 3ms 128B\n$/);
  });

  test('off with label: the banner is never created or queued', () => {
    const sink = memorySink();
    const record = createTail({ env: {}, sink, label: 'demo.example.test' });
    assert.equal(record('GET', '/', 200, 1, 1), false);
    assert.deepEqual(sink.lines, []);
    assert.equal(sink.listenerCount('error'), 0, 'off attaches nothing to the sink');
  });

  test('tailLabel: no banner label when the hostname embeds the configured credential', async () => {
    const credential = 'synthetic-agent-credential';
    assert.equal(tailLabel(credential, credential), undefined);
    assert.equal(tailLabel(`https://user:${credential}@demo.example.test`, credential), undefined, 'substring');
    assert.equal(tailLabel(`https://user:${credential}@demo.example.test`, ` ${credential}\n`), undefined, 'trimmed credential');
    const sink = memorySink();
    const record = createTail({ env: { AGENT_TAIL: '1' }, sink, clock: () => NOW, label: tailLabel(`x-${credential}.example.test`, credential) });
    assert.equal(record('GET', '/healthz', 200, 3, 128), true);
    await flush();
    assert.deepEqual(sink.lines, ['2026-12-05T20:41:12.913Z GET /healthz 200 3ms 128B\n'], 'only request lines, no banner');
    assert.ok(!sink.lines.join('').includes(credential));
  });

  test('tailLabel: banner still prints when the credential is empty or unset and the hostname is normal', async () => {
    for (const credential of ['', '   ', undefined, null]) assert.equal(tailLabel('demo.example.test', credential), 'demo.example.test');
    assert.equal(tailLabel('demo.example.test', 'synthetic-agent-credential'), 'demo.example.test');
    const sink = memorySink();
    createTail({ env: { AGENT_TAIL: '1' }, sink, clock: () => NOW, label: tailLabel('demo.example.test', '') });
    await flush();
    assert.deepEqual(sink.lines, ['2026-12-05T20:41:12.913Z tail: live requests for demo.example.test\n']);
  });

  test('tailLabel with the flag off: label present, no sink use, nothing printed', () => {
    const sink = memorySink();
    const record = createTail({ env: {}, sink, label: tailLabel('demo.example.test', '') });
    assert.equal(record('GET', '/', 200, 1, 1), false);
    assert.deepEqual(sink.lines, []);
    assert.equal(sink.listenerCount('error'), 0);
  });

  test('header ignorance: extra arguments such as headers never change the line', async () => {
    const lines = [];
    const sink = { write: (l) => { lines.push(l); return true; }, on() {} };
    const record = createTail({ env: { AGENT_TAIL: '1' }, sink, clock: () => NOW });
    record('GET', '/p', 200, 1, 1);
    record('GET', '/p', 200, 1, 1, { authorization: 'Bearer synthetic', cookie: 'sid=synthetic', 'x-forwarded-for': '192.0.2.1' });
    await flush();
    assert.equal(lines.length, 2);
    assert.equal(lines[0], lines[1]);
    assert.equal(formatTailLine.length, 5, 'formatter takes no headers argument (now is the only extra)');
  });
});

test('tailTarget applies the forwarding path semantics (pinnedTarget) to the tail', () => {
  assert.equal(tailTarget('/plain?q=1'), '/plain');
  assert.equal(tailTarget('http://user:synthetic-pass@other.example.test/p/q?x=1#f'), '/p/q');
  assert.equal(tailTarget('https://synthetic-token@other.example.test'), '/');
  assert.equal(tailTarget('//other.example.test/x?y=1'), '//other.example.test/x', 'network-path stays a path, as forwarded');
  assert.equal(tailTarget(''), '/');
  assert.equal(tailTarget(undefined), '/');
  assert.equal(tailTarget('http://[bad'), '/', 'unparsable targets never throw');
});

describe('sink isolation', () => {
  test('drop on backpressure: a stalled sink never throws or blocks, and later records are dropped', async () => {
    const accepted = [];
    // _write never calls back: the buffer fills and stays full.
    const stalled = new Writable({ highWaterMark: 16, write(chunk) { accepted.push(String(chunk)); } });
    const record = createTail({ env: { AGENT_TAIL: '1' }, sink: stalled, clock: () => NOW });
    const started = process.hrtime.bigint();
    assert.equal(record('GET', '/first', 200, 1, 1), true);
    await flush();
    assert.equal(stalled.writableNeedDrain, true, 'sink now reports backpressure');
    let results;
    assert.doesNotThrow(() => { results = Array.from({ length: 1000 }, (_, i) => record('GET', `/next-${i}`, 200, 1, 1)); });
    const elapsedMs = Number(process.hrtime.bigint() - started) / 1e6;
    assert.ok(results.every((r) => r === false), 'every record under backpressure is dropped');
    await flush();
    assert.equal(accepted.length, 1);
    assert.equal(stalled.writableLength, accepted[0].length, 'nothing was queued behind the full buffer');
    assert.equal(stalled.listenerCount('drain'), 0, 'never waits for drain');
    assert.ok(elapsedMs < 1000, `returned promptly (${elapsedMs} ms)`);
  });

  test('a throwing sink is swallowed; later records are dropped', async () => {
    let writes = 0;
    const sink = { write() { writes += 1; throw new Error('EPIPE'); }, on() {} };
    const record = createTail({ env: { AGENT_TAIL: '1' }, sink });
    assert.doesNotThrow(() => record('GET', '/', 200, 1, 1));
    await flush();
    assert.equal(record('GET', '/', 200, 1, 1), false);
    assert.equal(writes, 1);
  });

  test('a sink error event does not crash the process; later records are dropped', async () => {
    const sink = new Writable({ write(_c, _e, cb) { cb(new Error('EPIPE')); } });
    const record = createTail({ env: { AGENT_TAIL: '1' }, sink });
    assert.doesNotThrow(() => record('GET', '/', 200, 1, 1));
    await new Promise((r) => setImmediate(r));
    assert.equal(record('GET', '/', 200, 1, 1), false);
  });

  test('bounded handoff: at most TAIL_QUEUE_MAX lines wait for the sink; the rest are dropped', async () => {
    const sink = memorySink();
    const record = createTail({ env: { AGENT_TAIL: '1' }, sink, clock: () => NOW });
    const results = Array.from({ length: 1000 }, (_, i) => record('GET', `/q-${i}`, 200, 1, 1));
    assert.equal(results.filter(Boolean).length, TAIL_QUEUE_MAX);
    assert.ok(results.slice(0, TAIL_QUEUE_MAX).every(Boolean), 'the first lines are kept, in order');
    assert.deepEqual(sink.lines, []);
    await flush();
    assert.equal(sink.lines.length, TAIL_QUEUE_MAX);
    assert.match(sink.lines[0], / GET \/q-0 /);
    assert.match(sink.lines.at(-1), new RegExp(` GET /q-${TAIL_QUEUE_MAX - 1} `));
    // Once drained the queue accepts again.
    assert.equal(record('GET', '/again', 200, 1, 1), true);
    await flush();
    assert.match(sink.lines.at(-1), / GET \/again /);
  });

  test('a stalled terminal (unread pty) never blocks the event loop of the recording process', { timeout: 30000 }, async (t) => {
    // util-linux script(1) gives the child a pseudo-terminal stdout; nobody reads script's own stdout, so the pty
    // fills and stalls. Node writes TTYs synchronously, so a record() that wrote stdout inline would block the
    // child's event loop and its report (sent on inherited fd 3, not the pty) would never arrive.
    const child = spawn('script', ['-qefc', `"${process.execPath}" "$TAIL_CHILD"`, '/dev/null'], {
      stdio: ['pipe', 'pipe', 'pipe', 'pipe'],
      env: { ...process.env, TAIL_CHILD: fileURLToPath(new URL('./helpers/tail-stall-child.js', import.meta.url)) },
    });
    t.after(() => { if (child.exitCode === null) child.kill('SIGKILL'); });
    child.stdout.pause();
    let report = '';
    child.stdio[3].on('data', (d) => { report += d; });
    await until(() => report.includes('\n'), 10000);
    const r = JSON.parse(report);
    assert.equal(r.isTTY, true, 'the child stdout is a terminal');
    assert.ok(r.accepted < r.total, `the stalled sink dropped records instead of queueing them (${r.accepted}/${r.total})`);
    assert.ok(r.maxGap < 500, `event loop stayed responsive (max gap ${r.maxGap} ms)`);
    assert.ok(r.maxCall < 100, `record() returned promptly (max ${r.maxCall} ms)`);
  });

  test('a destroyed or ended sink drops the record', () => {
    for (const close of [(s) => s.destroy(), (s) => s.end()]) {
      const sink = memorySink();
      sink.on('error', () => {});
      const record = createTail({ env: { AGENT_TAIL: '1' }, sink });
      close(sink);
      assert.equal(record('GET', '/', 200, 1, 1), false);
    }
  });
});

describe('v0 hook (handleFrame)', () => {
  const fakeWs = () => ({ sent: [], send(data) { this.sent.push(JSON.parse(data)); } });

  test('flag off: no record and no timing capture', async (t) => {
    v0Handler = (req, res) => res.end('ok');
    // handleFrame's default reads the environment: with AGENT_TAIL unset, nothing is timed.
    const saved = process.env.AGENT_TAIL;
    delete process.env.AGENT_TAIL;
    t.after(() => { if (saved !== undefined) process.env.AGENT_TAIL = saved; });
    const ws = fakeWs();
    const timing = countTiming();
    try {
      await handleFrame(ws, { type: 'http_req', id: 'r1', method: 'GET', path: '/' }, undefined);
    } finally { timing.restore(); }
    assert.equal(timing.calls, 0);
    assert.equal(ws.sent[0].type, 'http_res');
    assert.equal(ws.sent[0].status, 200);
  });

  test('success records one line after the response is relayed', async () => {
    v0Handler = (req, res) => { res.statusCode = 201; res.end('x'.repeat(4300)); };
    const sink = memorySink();
    const ws = fakeWs();
    await handleFrame(ws, { type: 'http_req', id: 'r1', method: 'POST', path: '/api/orders?id=1', headers: {} }, undefined,
      { tail: createTail({ env: { AGENT_TAIL: '1' }, sink }) });
    await flush();
    assert.equal(ws.sent[0].status, 201);
    assert.equal(sink.lines.length, 1);
    assert.match(sink.lines[0], LINE);
    assert.match(sink.lines[0], / POST \/api\/orders 201 \d+ms 4\.2KiB\n$/);
  });

  test('unreachable origin records one 502 line sized as the relayed error body', async () => {
    v0Handler = (req) => req.socket.destroy();
    const sink = memorySink();
    const ws = fakeWs();
    await handleFrame(ws, { type: 'http_req', id: 'r2', method: 'GET', path: '/down', headers: {} }, undefined,
      { tail: createTail({ env: { AGENT_TAIL: '1' }, sink }) });
    assert.equal(ws.sent[0].status, 502);
    const size = Buffer.from(ws.sent[0].bodyBase64, 'base64').length;
    await flush();
    assert.equal(sink.lines.length, 1);
    assert.match(sink.lines[0], new RegExp(` GET /down 502 \\d+ms ${size}B\n$`));
  });

  test('absolute-form target: only the forwarded path is recorded, never scheme, authority or userinfo', async () => {
    v0Handler = (req, res) => res.end(req.url);
    const sink = memorySink();
    const ws = fakeWs();
    await handleFrame(ws, { type: 'http_req', id: 'r3', method: 'GET', path: 'http://user:synthetic-pass@other.example.test/abs/p?q=1#f', headers: {} },
      undefined, { tail: createTail({ env: { AGENT_TAIL: '1' }, sink }) });
    await flush();
    assert.equal(Buffer.from(ws.sent[0].bodyBase64, 'base64').toString(), '/abs/p?q=1', 'forwarded path');
    assert.equal(sink.lines.length, 1);
    assert.match(sink.lines[0], / GET \/abs\/p 200 \d+ms 10B\n$/);
    assert.ok(!/user|synthetic|other|example|http/.test(sink.lines[0]), sink.lines[0]);
  });
});

describe('v1 hook (createStreamHandler)', () => {
  function fakeWs() {
    return { readyState: 1, frames: [], send(data, cb) { this.frames.push(data); cb?.(); } };
  }
  async function run(handler, ws, { path = '/stream?q=1', headers = {} } = {}) {
    handler.onMessage(null, false, { type: 'req_start', sid: 7, method: 'GET', path, headers });
    handler.onMessage(null, false, { type: 'req_end', sid: 7 });
    await until(() => ws.frames.some((f) => typeof f === 'string' && /"res_end"|"abort"/.test(f)));
  }

  test('flag off: no stream tail state, no timing capture, no output', async (t) => {
    const o = await origin((req, res) => res.end('hello'));
    t.after(o.close);
    const ws = fakeWs();
    const handler = createStreamHandler(ws, o.url, { tail: null });
    const timing = countTiming();
    let seen;
    try {
      handler.onMessage(null, false, { type: 'req_start', sid: 7, method: 'GET', path: '/', headers: {} });
      seen = handler.streams.get(7);
      handler.onMessage(null, false, { type: 'req_end', sid: 7 });
      await until(() => ws.frames.some((f) => typeof f === 'string' && f.includes('res_end')));
    } finally { timing.restore(); }
    assert.equal(timing.calls, 0);
    assert.equal('tail' in seen, false, 'no per-request tail state on the stream');
  });

  test('flag on: one line at res_end with status, bytes and stripped path', async (t) => {
    const o = await origin((req, res) => { res.statusCode = 200; res.end('x'.repeat(4300)); });
    t.after(o.close);
    const ws = fakeWs();
    const sink = memorySink();
    const handler = createStreamHandler(ws, o.url, { tail: createTail({ env: { AGENT_TAIL: '1' }, sink }) });
    await run(handler, ws);
    await until(() => sink.lines.length === 1);
    assert.match(sink.lines[0], LINE);
    assert.match(sink.lines[0], / GET \/stream 200 \d+ms 4\.2KiB\n$/);
  });

  test('header ignorance end to end: request headers never change the line', async (t) => {
    const o = await origin((req, res) => res.end('same'));
    t.after(o.close);
    const strip = (l) => l.replace(/^\S+ /, '').replace(/ \d+ms /, ' Nms ');
    const lines = [];
    for (const headers of [{}, { authorization: 'Bearer synthetic', cookie: 'sid=synthetic', 'x-forwarded-for': '192.0.2.7', 'user-agent': 'synthetic/1.0' }]) {
      const ws = fakeWs();
      const sink = memorySink();
      await run(createStreamHandler(ws, o.url, { tail: createTail({ env: { AGENT_TAIL: '1' }, sink }) }), ws, { headers });
      await until(() => sink.lines.length === 1);
      lines.push(strip(sink.lines[0]));
    }
    assert.equal(lines[0], lines[1]);
    assert.ok(!/synthetic|192\.0\.2/.test(lines[1]));
  });

  test('absolute-form target: the line carries only the forwarded path, never URL credentials', async (t) => {
    const o = await origin((req, res) => res.end(req.url));
    t.after(o.close);
    const ws = fakeWs();
    const sink = memorySink();
    const handler = createStreamHandler(ws, o.url, { tail: createTail({ env: { AGENT_TAIL: '1' }, sink }) });
    await run(handler, ws, { path: 'https://user:synthetic-pass@other.example.test:8443/abs/s?q=1#f' });
    await until(() => sink.lines.length === 1);
    assert.match(sink.lines[0], LINE);
    assert.match(sink.lines[0], / GET \/abs\/s 200 \d+ms 10B\n$/);
    assert.ok(!/user|synthetic|other|example|https|8443/.test(sink.lines[0]), sink.lines[0]);
  });

  test('aborted stream emits one line with -', async (t) => {
    const o = await origin(() => { /* never answers */ });
    t.after(o.close);
    const ws = fakeWs();
    const sink = memorySink();
    const handler = createStreamHandler(ws, o.url, { tail: createTail({ env: { AGENT_TAIL: '1' }, sink }) });
    handler.onMessage(null, false, { type: 'req_start', sid: 9, method: 'GET', path: '/slow', headers: {} });
    handler.onMessage(null, false, { type: 'abort', sid: 9 });
    handler.onMessage(null, false, { type: 'abort', sid: 9 });
    await flush();
    assert.equal(sink.lines.length, 1);
    assert.match(sink.lines[0], / GET \/slow - \d+ms 0B\n$/);
  });
});

describe('agent end to end (loopback)', () => {
  const STARTUP_MS = 30000;
  async function agentRun(t, extra) {
    const o = await origin((req, res) => { res.statusCode = 200; res.end('origin-body'); });
    t.after(o.close);
    const server = http.createServer(async (req, res) => {
      for await (const _ of req) { /* drain */ }
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify({ id: 'synthetic-tail-id' }));
    });
    const wss = new WebSocketServer({ server });
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    t.after(() => { for (const ws of wss.clients) ws.terminate(); server.closeAllConnections(); server.close(); });
    const base = `127.0.0.1:${server.address().port}`;
    const env = { ...process.env, FASTDOG_AGENT_NO_MAIN: '0', AGENT_TOKEN: 'synthetic-agent-credential', AGENT_HOSTNAME: 'tail.example.test',
      AGENT_LOCAL_UPSTREAM: o.url, EDGE_HTTP_URL: `http://${base}`, EDGE_WS_URL: `ws://${base}/_fastdog/tunnel`, ...extra };
    if (extra.AGENT_TAIL === undefined) delete env.AGENT_TAIL;
    const connected = once(wss, 'connection');
    const child = spawn(process.execPath, ['src/index.js'], { env });
    t.after(() => { if (child.exitCode === null) child.kill('SIGKILL'); });
    let stdout = '';
    child.stdout.on('data', (d) => { stdout += d; });
    let timer;
    const expired = new Promise((_, rej) => { timer = setTimeout(() => rej(new Error('no tunnel connection')), STARTUP_MS); });
    const [ws] = await Promise.race([connected, expired]).finally(() => clearTimeout(timer));
    ws.send(JSON.stringify({ type: 'welcome' }));
    const response = new Promise((resolve) => ws.on('message', (d) => { const m = JSON.parse(String(d)); if (m.type === 'http_res') resolve(m); }));
    await until(() => stdout.includes('[agent] tunnel ready'), STARTUP_MS);
    ws.send(JSON.stringify({ type: 'http_req', id: 'e2e-1', method: 'GET', path: '/tail-e2e?secret=1', headers: { cookie: 'sid=synthetic' } }));
    const res = await response;
    assert.equal(res.status, 200);
    if (extra.AGENT_TAIL === '1') await until(() => /\/tail-e2e /.test(stdout), STARTUP_MS);
    else await new Promise((r) => setTimeout(r, 200));
    const exited = once(child, 'exit');
    child.kill('SIGTERM');
    await exited;
    return stdout;
  }

  const PRE_CHANGE = ['[agent] registering', '[agent] registered', '[agent] tunnel connected', '[agent] tunnel ready'];

  for (const value of [undefined, '0', 'true']) {
    test(`flag ${value === undefined ? 'unset' : `AGENT_TAIL=${value}`}: stdout is exactly the pre-change output`, { timeout: 2 * STARTUP_MS }, async (t) => {
      const stdout = await agentRun(t, value === undefined ? {} : { AGENT_TAIL: value });
      assert.deepEqual(stdout.split('\n').filter(Boolean), PRE_CHANGE);
    });
  }

  test('AGENT_TAIL=1: banner naming the hostname, then exactly one tail line for the request', { timeout: 2 * STARTUP_MS }, async (t) => {
    const stdout = await agentRun(t, { AGENT_TAIL: '1' });
    const lines = stdout.split('\n').filter(Boolean);
    const tails = lines.filter((l) => !l.startsWith('[agent]'));
    assert.deepEqual(lines.filter((l) => l.startsWith('[agent]')), PRE_CHANGE);
    assert.equal(tails.length, 2, stdout);
    assert.match(tails[0], / tail: live requests for tail\.example\.test$/);
    assert.match(tails[1] + '\n', LINE);
    assert.match(tails[1], / GET \/tail-e2e 200 \d+ms 11B$/);
    assert.ok(!/secret|synthetic|cookie/.test(tails[1]));
  });

  test('AGENT_TAIL=1 with the credential embedded in AGENT_HOSTNAME: no banner, credential never printed', { timeout: 2 * STARTUP_MS }, async (t) => {
    const stdout = await agentRun(t, { AGENT_TAIL: '1', AGENT_HOSTNAME: 'https://user:synthetic-agent-credential@tail.example.test' });
    const lines = stdout.split('\n').filter(Boolean);
    const tails = lines.filter((l) => !l.startsWith('[agent]'));
    assert.deepEqual(lines.filter((l) => l.startsWith('[agent]')), PRE_CHANGE);
    assert.equal(tails.length, 1, stdout);
    assert.match(tails[0], / GET \/tail-e2e 200 \d+ms 11B$/);
    assert.ok(!stdout.includes('synthetic-agent-credential'));
  });
});

test('image packaging: Dockerfile copies tail.js and .dockerignore admits it', () => {
  const docker = readFileSync('Dockerfile', 'utf8');
  assert.match(docker, /^COPY [^\n]*\btail\.js\b[^\n]* \.\/agent\/$/m);
  assert.match(readFileSync('.dockerignore', 'utf8'), /^!src\/tail\.js$/m);
  assert.match(docker, /ENTRYPOINT \["node", "agent\/index\.js"\]/, 'entrypoint unchanged');
});
