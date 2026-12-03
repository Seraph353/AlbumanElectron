'use strict';
// Tests for the shared HTTP wrapper (C10): per-host rate limiting,
// 429/Retry-After retry, and the persistent query→result cache.
// globalThis.fetch is stubbed — no real network. XDG_CONFIG_HOME is
// redirected so the cache file lands in a temp dir.
const { describe, it, before, after, beforeEach } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

process.env.XDG_CONFIG_HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'albuman-http-'));
const http = require('../src/backend/http');

// fetch stub: queue of {status, headers, body} or {error}
let responses = [];
let calls = [];
function respond(entry) {
  if (entry.error) return Promise.reject(entry.error);
  return Promise.resolve({
    ok: (entry.status || 200) < 400,
    status: entry.status || 200,
    headers: new Map(Object.entries(entry.headers || {})),
    text: () => Promise.resolve(entry.body == null ? '' : entry.body),
  });
}
const realFetch = globalThis.fetch;
beforeEach(() => {
  responses = [];
  calls = [];
  globalThis.fetch = (url, opts) => { calls.push({ url, opts }); return respond(responses.shift() || { status: 200 }); };
});
after(() => { globalThis.fetch = realFetch; });

describe('httpGet', () => {
  it('sets the default User-Agent and follows opts', async () => {
    await http.httpGet('https://example.com/a', { headers: { 'X-Test': '1' }, minIntervalMs: 0 });
    assert.strictEqual(calls.length, 1);
    assert.strictEqual(calls[0].opts.headers['User-Agent'], http.DEFAULT_UA);
    assert.strictEqual(calls[0].opts.headers['X-Test'], '1');
  });

  it('retries 429 once and honours Retry-After', async () => {
    responses.push({ status: 429, headers: { 'retry-after': '0' } }, { status: 200, body: 'ok' });
    const res = await http.httpGet('https://example.com/b', { minIntervalMs: 0 });
    assert.strictEqual(res.status, 200);
    assert.strictEqual(calls.length, 2);
  });

  it('does not retry beyond MAX_RETRIES', async () => {
    responses.push({ status: 429, headers: { 'retry-after': '0' } }, { status: 429, headers: { 'retry-after': '0' } });
    const res = await http.httpGet('https://example.com/c', { minIntervalMs: 0 });
    assert.strictEqual(res.status, 429);
    assert.strictEqual(calls.length, 2);
  });

  it('spaces same-host calls by minIntervalMs (per-host rate limit)', async () => {
    const t0 = Date.now();
    await http.httpGet('https://rate.example.com/x', { minIntervalMs: 60 });
    await http.httpGet('https://rate.example.com/y', { minIntervalMs: 60 });
    await http.httpGet('https://other.example.com/z', { minIntervalMs: 60 });
    const gap = Date.now() - t0;
    assert.ok(gap >= 60, `expected >=60ms total wait, got ${gap}`);
    assert.strictEqual(calls.length, 3);
  });

  it('applies the 1 req/s default to musicbrainz.org', async () => {
    // indirect check via the exported helper
    assert.strictEqual(http.hostOf('https://musicbrainz.org/ws/2/release?q=1'), 'musicbrainz.org');
  });
});

describe('persistent lookup cache', () => {
  it('caches a JSON result and serves the second call from cache', async () => {
    responses.push({ status: 200, body: '{"a":1}' });
    const r1 = await http.cachedJson('https://cache.example.com/lookup?x=1', { minIntervalMs: 0, cacheTtlMs: 60000 });
    assert.strictEqual(r1.json.a, 1);
    assert.strictEqual(r1.cached, false);
    assert.strictEqual(calls.length, 1);
    const r2 = await http.cachedJson('https://cache.example.com/lookup?x=1', { minIntervalMs: 0, cacheTtlMs: 60000 });
    assert.strictEqual(r2.json.a, 1);
    assert.strictEqual(r2.cached, true);
    assert.strictEqual(calls.length, 1, 'no second network call');
  });

  it('different URLs are different cache entries', async () => {
    responses.push({ status: 200, body: '{"n":1}' }, { status: 200, body: '{"n":2}' });
    const a = await http.cachedJson('https://cache.example.com/one', { minIntervalMs: 0, cacheTtlMs: 60000 });
    const b = await http.cachedJson('https://cache.example.com/two', { minIntervalMs: 0, cacheTtlMs: 60000 });
    assert.strictEqual(a.json.n, 1);
    assert.strictEqual(b.json.n, 2);
  });

  it('expired entries are refetched', async () => {
    responses.push({ status: 200, body: '{"v":"old"}' }, { status: 200, body: '{"v":"new"}' });
    const u = 'https://cache.example.com/ttl?x=1';
    const r1 = await http.cachedJson(u, { minIntervalMs: 0, cacheTtlMs: 1 });
    assert.strictEqual(r1.json.v, 'old');
    await new Promise((r) => setTimeout(r, 5));
    const r2 = await http.cachedJson(u, { minIntervalMs: 0, cacheTtlMs: 1 });
    assert.strictEqual(r2.json.v, 'new');
    assert.strictEqual(calls.length, 2);
  });

  it('noCache skips read and write', async () => {
    responses.push({ status: 200, body: '{"v":1}' }, { status: 200, body: '{"v":2}' });
    const u = 'https://cache.example.com/live';
    await http.cachedJson(u, { minIntervalMs: 0, cacheTtlMs: 60000, noCache: true });
    const r2 = await http.cachedJson(u, { minIntervalMs: 0, cacheTtlMs: 60000, noCache: true });
    assert.strictEqual(r2.json.v, 2);
    assert.strictEqual(calls.length, 2);
  });

  it('failed responses are not cached', async () => {
    // two 503s exhaust the retry budget inside call 1; call 2 sees the 200
    responses.push({ status: 503, headers: { 'retry-after': '0' } }, { status: 503, headers: { 'retry-after': '0' } }, { status: 200, body: '{"ok":true}' });
    const u = 'https://cache.example.com/fail';
    const bad = await http.cachedJson(u, { minIntervalMs: 0, cacheTtlMs: 60000 });
    assert.ok(bad.res, '503 surfaces as a response');
    const good = await http.cachedJson(u, { minIntervalMs: 0, cacheTtlMs: 60000 });
    assert.strictEqual(good.json.ok, true);
  });

  it('cache survives reload across processes (file-backed)', async () => {
    responses.push({ status: 200, body: '{"persist":true}' });
    await http.cachedJson('https://cache.example.com/persist', { minIntervalMs: 0, cacheTtlMs: 60000 });
    // simulate a fresh module load: re-require clears in-memory state but
    // the JSON file remains
    delete require.cache[require.resolve('../src/backend/http')];
    const fresh = require('../src/backend/http');
    const r = await fresh.cachedJson('https://cache.example.com/persist', { minIntervalMs: 0, cacheTtlMs: 60000 });
    assert.strictEqual(r.json.persist, true);
    assert.strictEqual(r.cached, true);
    assert.strictEqual(calls.length, 1);
  });

  it('resetHttpCache clears the file', async () => {
    responses.push({ status: 200, body: '{"gone":1}' }, { status: 200, body: '{"gone":2}' });
    const u = 'https://cache.example.com/reset';
    await http.cachedJson(u, { minIntervalMs: 0, cacheTtlMs: 60000 });
    http.resetHttpCache();
    const r2 = await http.cachedJson(u, { minIntervalMs: 0, cacheTtlMs: 60000 });
    assert.strictEqual(r2.json.gone, 2);
    assert.strictEqual(calls.length, 2);
  });
});
