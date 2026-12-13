// AGENT_TAIL live request tail (docs/CLI_TAIL.md). Off by default; only the exact value '1' enables it.
// One plain-text line per completed request on the agent's own stdout:
//   <UTC ISO-8601 ms> <METHOD> <path without query> <status|-> <ms>ms <size B|KiB>
// The formatter takes no headers, bodies or client identity, so none can reach the output (privacy parity with
// docs/TRAFFIC_LOGS.md). record() never touches the sink: it formats the line and hands it to a bounded queue
// (TAIL_QUEUE_MAX lines) drained on a later event-loop turn. It never throws, never awaits, never retries and
// drops the line when the queue is full or the sink is backpressured or broken.
// Node writes TTY and file stdout synchronously, so a stalled terminal would block the event
// loop inside write(). A sink with a numeric fd (process.stdout) is therefore written with asynchronous fs.write,
// one line in flight at a time: a stalled terminal blocks one libuv threadpool thread, never the forwarding path,
// and new lines are dropped once the queue is full.
import { write as fdWrite } from 'node:fs';

export const TAIL_PATH_MAX = 200;
// Upper bound of one written line, trailing newline included. Every character is printable ASCII (see clean()),
// so this is also the byte bound of each write.
export const TAIL_LINE_MAX = 512;
const METHOD_MAX = 32;
// Longest hostname shown in the banner. Real DNS hostnames are short; this is a display bound only.
export const TAIL_HOSTNAME_MAX = 200;
// Lines waiting for the sink; anything beyond is dropped, so a stalled sink costs at most this much memory.
export const TAIL_QUEUE_MAX = 64;

export function tailEnabled(env = process.env) {
  return env.AGENT_TAIL === '1';
}

// Anything outside printable ASCII (control characters, ESC sequences, newlines, non-ASCII) is percent-encoded
// from its UTF-8 bytes, so a request target cannot forge extra lines or terminal escapes. Stops at max chars
// without splitting an escape.
function clean(value, max) {
  let out = '';
  for (const ch of String(value)) {
    const code = ch.codePointAt(0);
    const piece = code >= 0x20 && code < 0x7f && ch !== ' '
      ? ch
      : [...Buffer.from(ch, 'utf8')].map((b) => '%' + b.toString(16).toUpperCase().padStart(2, '0')).join('');
    if (out.length + piece.length > max) break;
    out += piece;
  }
  return out;
}

export function tailPath(path) {
  let p = typeof path === 'string' && path ? path : '/';
  const cut = p.search(/[?#]/);
  if (cut >= 0) p = p.slice(0, cut);
  return clean(p || '/', TAIL_PATH_MAX);
}

export function tailSize(bytes) {
  const n = Number.isFinite(bytes) && bytes > 0 ? Math.floor(bytes) : 0;
  return n < 1024 ? `${n}B` : `${(n / 1024).toFixed(1)}KiB`;
}

export function tailStatus(status) {
  return Number.isInteger(status) && status >= 100 && status <= 999 ? String(status) : '-';
}

export function formatTailLine(method, path, status, ms, bytes, now = new Date()) {
  const elapsed = Number.isFinite(ms) && ms > 0 ? Math.round(ms) : 0;
  const line = `${now.toISOString()} ${clean(method || '-', METHOD_MAX) || '-'} ${tailPath(path)} ${tailStatus(status)} ${elapsed}ms ${tailSize(bytes)}`;
  return (line.length > TAIL_LINE_MAX - 1 ? line.slice(0, TAIL_LINE_MAX - 1) : line) + '\n';
}

// One banner line per tail session naming the hostname the live requests belong to, so a single
// `AGENT_TAIL=1` run is self-describing end to end. The hostname comes from the operator's own env and is
// cleaned like every other field (no line or escape forgery). Emitted through the same bounded queue as
// request lines, before any of them.
export function formatTailBanner(hostname, now = new Date()) {
  const label = clean(hostname || '-', TAIL_HOSTNAME_MAX) || '-';
  const line = `${now.toISOString()} tail: live requests for ${label}`;
  return (line.length > TAIL_LINE_MAX - 1 ? line.slice(0, TAIL_LINE_MAX - 1) : line) + '\n';
}

const NOOP = () => false;

/**
 * Returns record(method, path, status, ms, bytes) when AGENT_TAIL is exactly '1', otherwise a shared no-op.
 * Callers must check tailEnabled() first and collect no per-request state when it is off.
 * record() returns true when the line was queued for the sink and false when it was dropped.
 * When label is given (the agent's registered hostname), the banner line is queued first, so it precedes
 * every request line on the sink.
 */
export function createTail({ env = process.env, sink = process.stdout, clock = () => new Date(), label } = {}) {
  if (!tailEnabled(env)) return NOOP;
  let broken = false;
  let scheduled = false;
  let inflight = false;
  const queue = [];
  const fd = Number.isInteger(sink.fd) ? sink.fd : null;
  // A failing stdout (EPIPE, closed pipe) must not crash forwarding through an unhandled 'error' event; once it
  // fails, every later record is dropped.
  try { sink.on?.('error', () => { broken = true; }); } catch { broken = true; }
  const unavailable = () => broken || sink.writableNeedDrain || sink.destroyed || sink.writableEnded;
  const schedule = () => { if (!scheduled) { scheduled = true; setImmediate(drain); } };
  if (label !== undefined) {
    // Queued, not written directly: the banner takes the same bounded async path as every request line
    // (dropped under backpressure, never blocks, never throws into the caller). It schedules its own
    // drain so it prints even when no request ever completes.
    queue.push(formatTailBanner(label, clock()));
    schedule();
  }

  function writeFd(buf) {
    fdWrite(fd, buf, 0, buf.length, null, (err, written) => {
      if (!err && written < buf.length) { writeFd(buf.subarray(written)); return; }
      inflight = false;
      // EAGAIN (non-blocking pipe full) drops just this line; any other error breaks the sink.
      if (err && err.code !== 'EAGAIN') broken = true;
      if (broken) queue.length = 0;
      else if (queue.length) schedule();
    });
  }

  function drain() {
    scheduled = false;
    try {
      while (queue.length && !inflight) {
        // Drop instead of waiting behind a full buffer; never wait for 'drain'.
        if (unavailable()) { queue.length = 0; return; }
        const line = queue.shift();
        if (fd === null) sink.write(line);
        else { inflight = true; writeFd(Buffer.from(line)); }
      }
    } catch {
      broken = true;
      inflight = false;
      queue.length = 0;
    }
  }

  return function record(method, path, status, ms, bytes) {
    try {
      if (unavailable() || queue.length >= TAIL_QUEUE_MAX) return false;
      queue.push(formatTailLine(method, path, status, ms, bytes, clock()));
      schedule();
      return true;
    } catch {
      return false;
    }
  };
}
