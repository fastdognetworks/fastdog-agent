// Stored-response head validator for the edge cache (docs/CDN_CACHING.md sections 7 and 8). One module with an agent
// copy (agent/cache-head.js, byte-identical; parity test in test/edge-cache-head.test.js), the same arrangement as
// pinnedTarget. Input is a complete raw field list: Node's flat rawHeaders array ([name, value, name, value, ...]) or
// a list of [name, value] pairs. Never a merged headers object: merging hides repeated singleton fields.
import { validateHeaderName, validateHeaderValue } from 'node:http';

// Node's HTTP client truncates a response head silently at this many raw fields; a head at the cap cannot be shown
// to be complete (>=), so it is never stored.
export const CACHE_HEAD_FIELD_CAP = 1000;
// RFC 9111 section 1.2.2: larger delta-seconds are treated as this value.
export const MAX_DELTA_SECONDS = 2147483648;
// Hop-by-hop response fields: removed from the stored head, never stored. Also the only names a response
// Connection field may nominate.
export const CACHE_HOP_FIELDS = Object.freeze(['connection', 'keep-alive', 'proxy-connection', 'te', 'trailer', 'trailers',
  'upgrade', 'proxy-authenticate', 'proxy-authorization']);
const HOP = new Set(CACHE_HOP_FIELDS);
const CONNECTION_TOKENS = new Set([...CACHE_HOP_FIELDS, 'close']);
// Replay-safe response set: every stored field is one of these (lowercase).
export const REPLAY_SAFE_RESPONSE_FIELDS = Object.freeze(['content-type', 'content-length', 'content-encoding', 'content-language',
  'content-disposition', 'cache-control', 'expires', 'date', 'age', 'etag', 'last-modified', 'accept-ranges', 'link', 'server',
  'x-content-type-options', 'x-frame-options', 'content-security-policy', 'strict-transport-security', 'referrer-policy',
  'permissions-policy', 'cross-origin-resource-policy', 'cross-origin-opener-policy', 'cross-origin-embedder-policy',
  'access-control-allow-origin', 'timing-allow-origin']);
const SAFE = new Set(REPLAY_SAFE_RESPONSE_FIELDS);
// Allowed only with the exact value "*".
const STAR_ONLY = new Set(['access-control-allow-origin', 'timing-allow-origin']);
// The only replay-safe fields that may repeat.
const REPEATABLE = new Set(['cache-control', 'link']);
// The one repeated-field rule, shared by capture (validateCacheHead), the 304 head (validateNotModifiedHead) and the
// unstored-head 304 fallback (validateHeadValidators): counts lower in counts and returns true when it is a repeat of
// a field that may not repeat.
function repeatsNonRepeatable(counts, lower) {
  const seen = (counts.get(lower) || 0) + 1;
  counts.set(lower, seen);
  return seen > 1 && !REPEATABLE.has(lower);
}
const TOKEN = /^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/;
const QUOTED_STRING = /^"(?:[\t\x20\x21\x23-\x5b\x5d-\x7e\x80-\xff]|\\[\t\x20-\x7e\x80-\xff])*"$/;
const CANONICAL_LENGTH = /^(?:0|[1-9][0-9]{0,12})$/;
const CANONICAL_DECIMAL = /^(?:0|[1-9][0-9]*)$/;
// RFC 9110 section 8.8.3 entity-tag: optional weak prefix, then a quoted opaque tag of etagc characters.
export const ENTITY_TAG = /^(?:W\/)?"[\x21\x23-\x7e\x80-\xff]*"$/;
// The only stored fields a 304 may refresh (M2 slice B). Date and Age describe the 304 itself, so they are always
// taken from it (removed when it omits them); Cache-Control and Expires are replaced only when the 304 sends them.
export const NOT_MODIFIED_REFRESH_FIELDS = Object.freeze(['cache-control', 'expires', 'date', 'age']);
const ALWAYS_FROM_304 = new Set(['date', 'age']);
const REFRESH = new Set(NOT_MODIFIED_REFRESH_FIELDS);
// Client-hint negotiation (RFC 8942): a response carrying either field asks for device-dependent request fields that
// are not cache key inputs, so its representation may vary on them. Declined like an unsupported Vary.
export const CLIENT_HINT_NEGOTIATION_FIELDS = Object.freeze(['accept-ch', 'critical-ch']);
const CLIENT_HINTS = new Set(CLIENT_HINT_NEGOTIATION_FIELDS);

const decline = (reason) => ({ eligible: false, reason });

// Field rules shared by every head validator here (stored head, 304 head, validators of an unstored head): each name
// and value is one Node accepts, and a Connection field nominates only the fixed hop-by-hop names (or close).
function fieldsValid(pairs) {
  for (const [name, value] of pairs) {
    try { validateHeaderName(name); validateHeaderValue(name, value); } catch { return false; }
  }
  return true;
}
function connectionNominationValid(value) {
  for (const token of value.split(',')) {
    const t = token.trim().toLowerCase();
    if (t && !CONNECTION_TOKENS.has(t)) return false;
  }
  return true;
}

/**
 * The value with leading and trailing SP / HTAB removed (HTTP optional whitespace; no other character is trimmed).
 * Linear: one scan from each end. A trailing-whitespace regex retries from every position of an interior space run,
 * which is quadratic on a hostile header value.
 */
export function trimSpTab(value) {
  let start = 0;
  let end = value.length;
  while (start < end && (value.charCodeAt(start) === 0x20 || value.charCodeAt(start) === 0x09)) start++;
  while (end > start && (value.charCodeAt(end - 1) === 0x20 || value.charCodeAt(end - 1) === 0x09)) end--;
  return start === 0 && end === value.length ? value : value.slice(start, end);
}

/**
 * True iff a Vary field value names exactly the single field Accept-Encoding (comma-split, trimmed, lowercased). Any
 * other name, `*`, several names (even a repeated Accept-Encoding) and empty list elements are not supported.
 */
export function varyIsAcceptEncoding(value) {
  if (typeof value !== 'string') return false;
  const names = value.split(',').map((item) => trimSpTab(item).toLowerCase());
  return names.length === 1 && names[0] === 'accept-encoding';
}

/** [[name, value], ...] from a flat rawHeaders array or a pair list; null when malformed. */
export function rawFieldPairs(raw) {
  if (!Array.isArray(raw)) return null;
  if (raw.every((item) => Array.isArray(item))) {
    return raw.every((item) => item.length === 2 && typeof item[0] === 'string' && typeof item[1] === 'string') ? raw.map(([n, v]) => [n, v]) : null;
  }
  if (raw.length % 2 !== 0 || !raw.every((item) => typeof item === 'string')) return null;
  const out = [];
  for (let i = 0; i < raw.length; i += 2) out.push([raw[i], raw[i + 1]]);
  return out;
}

// Delta-seconds: a canonical decimal (no quotes, sign, fraction or leading zero), clamped. NaN when malformed.
function deltaSeconds(value) {
  if (typeof value !== 'string' || !CANONICAL_DECIMAL.test(value)) return NaN;
  return value.length > 10 ? MAX_DELTA_SECONDS : Math.min(Number(value), MAX_DELTA_SECONDS);
}

/**
 * The comma-separated elements of one field value, untrimmed, in order; commas inside a quoted-string do not split (a
 * backslash inside one escapes the next character). null when a quoted-string is left unterminated. Linear.
 */
export function quotedListItems(value) {
  const items = [];
  let start = 0;
  let quoted = false;
  for (let i = 0; i < value.length; i++) {
    const c = value.charCodeAt(i);
    if (quoted && c === 0x5c) { i++; continue; }
    if (c === 0x22) quoted = !quoted;
    else if (c === 0x2c && !quoted) { items.push(value.slice(start, i)); start = i + 1; }
  }
  if (quoted) return null;
  items.push(value.slice(start));
  return items;
}

// Directives of every Cache-Control value in raw order. Commas inside a quoted-string do not split.
export function cacheControlDirectives(values) {
  const out = [];
  for (const value of values) {
    const items = quotedListItems(value);
    if (!items) return null;
    for (const item of items) out.push(item);
  }
  const directives = [];
  for (const item of out) {
    const text = trimSpTab(item);
    if (!text) continue;
    const eq = text.indexOf('=');
    const name = eq < 0 ? text : text.slice(0, eq);
    const value = eq < 0 ? undefined : text.slice(eq + 1);
    if (!TOKEN.test(name) || (value !== undefined && !TOKEN.test(value) && !QUOTED_STRING.test(value))) return null;
    directives.push({ name: name.toLowerCase(), value });
  }
  return directives;
}

/**
 * Validate an origin response head for storage. Returns { eligible: false, reason } or { eligible: true, fields,
 * sMaxAge, age, date, contentLength } where fields is the stored list ([name, value] pairs, raw order, original name
 * case, hop-by-hop fields removed), sMaxAge the freshness lifetime in seconds, age the origin Age (undefined when
 * absent), date the parsed origin Date in ms (undefined when absent or unparseable), contentLength the declared
 * length (undefined when absent) and vary true when the head carries the one supported Vary: Accept-Encoding field
 * (stored in fields; any other Vary, or a second Vary field, declines with reason vary). M2 slice B: revalidate is
 * true for a revalidation-only head (no-cache, or s-maxage=0, or max-age=0 without s-maxage, each with a validator;
 * sMaxAge is then 0 and the object is never served without an origin revalidation); etag and lastModified are the
 * stored validators (undefined when absent or not a valid entity-tag / date). no-store and private always decline.
 */
export function validateCacheHead(status, raw, { fieldCap = CACHE_HEAD_FIELD_CAP } = {}) {
  const pairs = rawFieldPairs(raw);
  if (!pairs) return decline('invalid_field');
  if (pairs.length >= fieldCap) return decline('field_cap');
  if (status !== 200) return decline('status');
  if (!fieldsValid(pairs)) return decline('invalid_field');
  const fields = [];
  const counts = new Map();
  let transferCodings = 0;
  let vary = false;
  for (const [name, value] of pairs) {
    const lower = name.toLowerCase();
    if (lower === 'transfer-encoding') {
      transferCodings++;
      if (transferCodings > 1 || value.trim().toLowerCase() !== 'chunked') return decline('transfer_coding');
      continue;
    }
    if (lower === 'connection' && !connectionNominationValid(value)) return decline('connection_nomination');
    if (HOP.has(lower)) continue;
    if (lower === 'set-cookie') return decline('set_cookie');
    if (lower === 'vary') {
      if (vary || !varyIsAcceptEncoding(value)) return decline('vary');
      vary = true;
      fields.push([name, value]);
      continue;
    }
    if (CLIENT_HINTS.has(lower)) return decline('vary');
    if (!SAFE.has(lower)) return decline('field_not_replay_safe');
    if (STAR_ONLY.has(lower) && value !== '*') return decline('field_not_replay_safe');
    if (repeatsNonRepeatable(counts, lower)) return decline('duplicate_field');
    fields.push([name, value]);
  }
  const valueOf = (lower) => fields.find(([name]) => name.toLowerCase() === lower)?.[1];
  let contentLength;
  const declared = valueOf('content-length');
  if (declared !== undefined) {
    if (!CANONICAL_LENGTH.test(declared)) return decline('content_length');
    contentLength = Number(declared);
  }
  const directives = cacheControlDirectives(fields.filter(([name]) => name.toLowerCase() === 'cache-control').map(([, value]) => value));
  if (!directives) return decline('cache_control_malformed');
  let sMaxAge;
  let maxAge;
  let noCache = false;
  for (const { name, value } of directives) {
    if (name === 'no-store' || name === 'private') return decline('cache_control');
    // Any no-cache, field-qualified or not, makes the response revalidation-only (never served unvalidated).
    if (name === 'no-cache') noCache = true;
    if (name === 's-maxage' || name === 'max-age') {
      const seconds = deltaSeconds(value);
      if (Number.isNaN(seconds)) return decline('cache_control_malformed');
      if (name === 'max-age') {
        if (maxAge !== undefined) return decline('cache_control_malformed');
        maxAge = seconds;
      } else {
        if (sMaxAge !== undefined) return decline('cache_control_malformed');
        sMaxAge = seconds;
      }
    }
  }
  const etag = validatorValue(valueOf('etag'), 'etag');
  const lastModified = validatorValue(valueOf('last-modified'), 'last-modified');
  const validator = etag !== undefined || lastModified !== undefined;
  // Revalidation-only (M2 slice B): no-cache, or a zero shared lifetime (s-maxage=0, or max-age=0 without s-maxage),
  // with a validator. Without a validator such a response declines exactly as in M1.
  let revalidate = false;
  if (noCache) {
    if (!validator) return decline('cache_control');
    revalidate = true;
  } else if (sMaxAge === undefined || sMaxAge <= 0) {
    if (!validator || !(sMaxAge === 0 || (sMaxAge === undefined && maxAge === 0))) return decline('no_shared_consent');
    revalidate = true;
  }
  let age;
  const ageValue = valueOf('age');
  if (ageValue !== undefined) {
    age = deltaSeconds(ageValue);
    if (Number.isNaN(age)) return decline('age');
  }
  let date;
  const dateValue = valueOf('date');
  if (dateValue !== undefined) {
    const parsed = Date.parse(dateValue);
    date = Number.isFinite(parsed) ? parsed : undefined;
  }
  return { eligible: true, fields, sMaxAge: revalidate ? 0 : sMaxAge, age, date, contentLength, vary, revalidate, etag, lastModified };
}

// A stored validator: the ETag when it is a valid entity-tag, the Last-Modified when it is a strict IMF-fixdate;
// otherwise undefined (the field is still stored and replayed, but it is not a validator).
function validatorValue(value, name) {
  if (value === undefined) return undefined;
  if (name === 'etag') return ENTITY_TAG.test(value) ? value : undefined;
  return parseImfFixdate(value) === undefined ? undefined : value;
}

// Singleton fields an edge 304 built from an unstored head can read or emit (validators, Date, Age, Expires, Vary,
// the declared Content-Length). A repeated one declines, as in validateCacheHead: Node's parser keeps only one of the
// copies, so a merged view could carry a value the origin did not send alone. Cache-Control may repeat (combined).
export const NOT_MODIFIED_DECISION_SINGLETON_FIELDS = Object.freeze(['etag', 'last-modified', 'date', 'age', 'expires', 'vary',
  'content-length']);
const NOT_MODIFIED_DECISION_SINGLETONS = new Set(NOT_MODIFIED_DECISION_SINGLETON_FIELDS);

/**
 * The validators of a response head the cache does not store (M2 slice B: a revalidation 200 that declines capture,
 * evaluated against the client's own precondition), under the same field rules validateCacheHead applies to them:
 * complete raw list below the field cap, valid names and values, a Connection field nominating only hop-by-hop names
 * (a nominated ETag / Last-Modified, or any other nomination, declines), and at most one field of each
 * NOT_MODIFIED_DECISION_SINGLETON_FIELDS name (ETag, Last-Modified and every singleton an edge 304 can emit). Returns { eligible: false, reason } (the head must never be answered with a 304) or { eligible: true, etag,
 * lastModified }, each undefined when absent or not a valid entity-tag / strict IMF-fixdate (never a match).
 */
export function validateHeadValidators(raw, { fieldCap = CACHE_HEAD_FIELD_CAP } = {}) {
  const pairs = rawFieldPairs(raw);
  if (!pairs) return decline('invalid_field');
  if (pairs.length >= fieldCap) return decline('field_cap');
  if (!fieldsValid(pairs)) return decline('invalid_field');
  const counts = new Map();
  const found = new Map();
  for (const [name, value] of pairs) {
    const lower = name.toLowerCase();
    if (lower === 'connection' && !connectionNominationValid(value)) return decline('connection_nomination');
    if (!NOT_MODIFIED_DECISION_SINGLETONS.has(lower)) continue;
    if (repeatsNonRepeatable(counts, lower)) return decline('duplicate_field');
    found.set(lower, value);
  }
  return { eligible: true, etag: validatorValue(found.get('etag'), 'etag'), lastModified: validatorValue(found.get('last-modified'), 'last-modified') };
}

const IMF_FIXDATE = /^(?:Mon|Tue|Wed|Thu|Fri|Sat|Sun), (\d{2}) (Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec) (\d{4}) (\d{2}):(\d{2}):(\d{2}) GMT$/;
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
/**
 * An IMF-fixdate (RFC 9110 section 5.6.7) in ms, or undefined. Only the preferred format is accepted (an obsolete or
 * lenient spelling, or any other Date.parse input such as "0", is not a date here). The timestamp is built with an
 * explicit four-digit year (setUTCFullYear: Date.UTC would map years 0000-0099 to 1900-1999), and the value must
 * format back to exactly itself, so an impossible day, a wrong weekday or an out-of-range time never parses.
 */
export function parseImfFixdate(value) {
  const m = typeof value === 'string' ? IMF_FIXDATE.exec(value) : null;
  if (!m) return undefined;
  const date = new Date(0);
  date.setUTCFullYear(Number(m[3]), MONTHS.indexOf(m[2]), Number(m[1]));
  date.setUTCHours(Number(m[4]), Number(m[5]), Number(m[6]), 0);
  const ms = date.getTime();
  return Number.isFinite(ms) && date.toUTCString() === value ? ms : undefined;
}

/**
 * Validate a 304 (Not Modified) head received for an edge revalidation (M2 slice B). The same complete-raw-list rules
 * as validateCacheHead apply (field cap, valid names and values, Connection nominations, no Set-Cookie, replay-safe
 * set, duplicate singletons, one Vary: Accept-Encoding at most, canonical Content-Length, Cache-Control syntax); a 304
 * carries no body, so any Transfer-Encoding declines. Returns { eligible: false, reason } or { eligible: true, fields,
 * refresh, etag, lastModified, vary }: fields is the 304's stored-eligible list, refresh only its
 * NOT_MODIFIED_REFRESH_FIELDS in raw order (the only fields that may enter a stored head), etag / lastModified the
 * raw values it sent (undefined when absent; the caller requires them to equal the stored ones).
 */
export function validateNotModifiedHead(raw, { fieldCap = CACHE_HEAD_FIELD_CAP } = {}) {
  const pairs = rawFieldPairs(raw);
  if (!pairs) return decline('invalid_field');
  if (pairs.length >= fieldCap) return decline('field_cap');
  if (!fieldsValid(pairs)) return decline('invalid_field');
  const fields = [];
  const counts = new Map();
  let vary = false;
  for (const [name, value] of pairs) {
    const lower = name.toLowerCase();
    if (lower === 'transfer-encoding') return decline('transfer_coding');
    if (lower === 'connection' && !connectionNominationValid(value)) return decline('connection_nomination');
    if (HOP.has(lower)) continue;
    if (lower === 'set-cookie') return decline('set_cookie');
    if (lower === 'vary') {
      if (vary || !varyIsAcceptEncoding(value)) return decline('vary');
      vary = true;
      fields.push([name, value]);
      continue;
    }
    if (CLIENT_HINTS.has(lower)) return decline('vary');
    if (!SAFE.has(lower)) return decline('field_not_replay_safe');
    if (STAR_ONLY.has(lower) && value !== '*') return decline('field_not_replay_safe');
    if (repeatsNonRepeatable(counts, lower)) return decline('duplicate_field');
    fields.push([name, value]);
  }
  const valueOf = (lower) => fields.find(([name]) => name.toLowerCase() === lower)?.[1];
  const declared = valueOf('content-length');
  if (declared !== undefined && !CANONICAL_LENGTH.test(declared)) return decline('content_length');
  if (!cacheControlDirectives(fields.filter(([name]) => name.toLowerCase() === 'cache-control').map(([, value]) => value))) {
    return decline('cache_control_malformed');
  }
  return { eligible: true, fields, refresh: fields.filter(([name]) => REFRESH.has(name.toLowerCase())), etag: valueOf('etag'),
    lastModified: valueOf('last-modified'), vary };
}

/**
 * The stored head after a 304 refresh: the stored fields with Date and Age always replaced by the 304's (removed when
 * it has none) and Cache-Control / Expires replaced only when the 304 carries them, the 304's values appended in raw
 * order. No other field of the 304 can enter the result. The caller re-validates the result with validateCacheHead.
 */
export function refreshedFields(stored, refresh) {
  const replaced = new Set(ALWAYS_FROM_304);
  for (const [name] of refresh) if (REFRESH.has(name.toLowerCase())) replaced.add(name.toLowerCase());
  return [...stored.filter(([name]) => !replaced.has(name.toLowerCase())).map(([n, v]) => [n, v]),
    ...refresh.filter(([name]) => REFRESH.has(name.toLowerCase())).map(([n, v]) => [n, v])];
}

/**
 * True when a 304's stored-eligible fields (validateNotModifiedHead().fields) supply a field outside
 * NOT_MODIFIED_REFRESH_FIELDS whose value differs from the stored head's: a name the stored head lacks, or a value
 * (repeated fields joined with ", " in raw order) that is not identical. Such a 304 describes a head the cache does
 * not hold (a changed Content-Security-Policy, Content-Type, Content-Disposition, ...), so the stored object must not
 * be refreshed: the caller unindexes it and the next fill stores the new head. Names compare case-insensitively,
 * values exactly. A 304 repeating identical values supersedes nothing.
 */
export function notModifiedSupersedes(stored, fields) {
  const combined = (list) => {
    const map = new Map();
    for (const [name, value] of list) {
      const lower = name.toLowerCase();
      if (!REFRESH.has(lower)) map.set(lower, map.has(lower) ? `${map.get(lower)}, ${value}` : value);
    }
    return map;
  };
  const held = combined(stored);
  for (const [name, value] of combined(fields)) if (held.get(name) !== value) return true;
  return false;
}

/**
 * The content coding of a stored field list ([name, value] pairs): 'identity' when Content-Encoding is absent or
 * identity, otherwise its single coding, trimmed and lowercased. null when the field is repeated, empty, a coding chain
 * ("gzip, br") or not a token: the cache never stores such a head (docs/CDN_CACHING.md section 1, "Content-Encoding
 * guard"). The caller compares the result with the request's vary key, so an unknown coding is never stored either.
 */
export function contentCoding(fields) {
  const values = fields.filter(([name]) => name.toLowerCase() === 'content-encoding').map(([, value]) => value);
  if (!values.length) return 'identity';
  if (values.length > 1) return null;
  const coding = trimSpTab(values[0]).toLowerCase();
  return TOKEN.test(coding) ? coding : null;
}
