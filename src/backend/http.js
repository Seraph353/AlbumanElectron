'use strict';
// Shared HTTP wrapper (C10): one place for timeouts, a default
// User-Agent, per-host rate limiting with Retry-After handling, and a
// small persistent query→result cache. art.js, lyrics.js and mb.js all
// route their fetches through this module.
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { appdataBase, log } = require('./util');

const DEFAULT_UA = 'Albuman/1.0 (local music library maintenance tool)';
const DEFAULT_TIMEOUT_MS = 20000;
const MAX_RETRIES = 1;
const RETRY_CAP_MS = 30000;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ---- per-host rate limiting ----
// minIntervalMs(url, opts) decides the spacing; callers override with
// opts.minIntervalMs (mb.js keeps the documented 1 req/s for
// musicbrainz.org). State is keyed by host so different hosts never
// block each other.
const hostState = new Map(); // host -> { last: timestamp, minInterval }
function minIntervalFor(url, opts) {
  if (opts && opts.minIntervalMs != null) return opts.minIntervalMs;
  const host = hostOf(url);
  return /(^|\.)musicbrainz\.org$/i.test(host) ? 1000 : 0;
}
function hostOf(url) {
  try { return new URL(url).host; } catch { return ''; }
}

async function httpGet(url, opts = {}) {
  const headers = { 'User-Agent': DEFAULT_UA, ...(opts.headers || {}) };
  const timeoutMs = opts.timeoutMs || DEFAULT_TIMEOUT_MS;
  const minInterval = minIntervalFor(url, opts);
  const host = hostOf(url);
  for (let attempt = 0; attempt <= MAX_RETRIES; attempt++) {
    if (minInterval > 0) {
      const st = hostState.get(host) || { last: 0 };
      const wait = st.last + minInterval - Date.now();
      if (wait > 0) await sleep(wait);
      hostState.set(host, { last: Date.now() });
    }
    const ctrl = new AbortController();
    const t = setTimeout(() => ctrl.abort(), timeoutMs);
    let res;
    try {
      res = await fetch(url, { headers, signal: ctrl.signal, redirect: 'follow' });
    } catch (e) {
      if (attempt < MAX_RETRIES) { await sleep(1000); continue; }
      throw e;
    } finally { clearTimeout(t); }
    if ((res.status === 429 || res.status === 503) && attempt < MAX_RETRIES) {
      let wait = 2000;
      const ra = Number(res.headers.get('retry-after'));
      if (Number.isFinite(ra) && ra >= 0) wait = Math.min(ra * 1000, RETRY_CAP_MS);
      log('Albuman.HTTP', 'info', `${res.status} from ${host}; retrying in ${wait}ms`);
      await sleep(wait);
      continue;
    }
    return res;
  }
}

// ---- persistent query→result cache ----
// Small JSON file under the app config dir; keyed by method+URL+UA-relevant
// headers hash. Capped entries (oldest pruned) and a per-entry TTL.
const CACHE_FILE = 'http_cache.json';
const CACHE_MAX_ENTRIES = 1000;
const DEFAULT_TTL_MS = 24 * 60 * 60 * 1000;
let cacheDirty = false;
function cachePath() { return path.join(appdataBase(), CACHE_FILE); }
function loadCache() {
  try {
    const d = JSON.parse(fs.readFileSync(cachePath(), 'utf8'));
    if (d && typeof d === 'object' && d.entries && typeof d.entries === 'object') return d;
  } catch {}
  return { entries: {} };
}
function saveCache(cache) {
  try { fs.writeFileSync(cachePath(), JSON.stringify(cache), 'utf8'); } catch {}
}
function cacheKey(url, opts) {
  const h = crypto.createHash('sha1')
    .update(`${url}\n${JSON.stringify(opts && opts.headers || {})}`)
    .digest('hex');
  return h;
}
function cacheGet(key, ttlMs) {
  const cache = loadCache();
  const e = cache.entries[key];
  if (!e) return null;
  if (Date.now() - e.ts > (ttlMs != null ? ttlMs : DEFAULT_TTL_MS)) {
    delete cache.entries[key];
    return null;
  }
  return e.body;
}
function cacheSet(key, body) {
  const cache = loadCache();
  cache.entries[key] = { ts: Date.now(), body };
  const keys = Object.keys(cache.entries);
  if (keys.length > CACHE_MAX_ENTRIES) {
    keys.sort((a, b) => cache.entries[a].ts - cache.entries[b].ts);
    for (const k of keys.slice(0, keys.length - CACHE_MAX_ENTRIES)) delete cache.entries[k];
  }
  saveCache(cache);
}
// Fetch-through cache for text responses. opts.cacheTtlMs overrides TTL;
// opts.noCache skips both read and write.
async function cachedText(url, opts = {}) {
  const key = cacheKey(url, opts);
  if (!opts.noCache) {
    const hit = cacheGet(key, opts.cacheTtlMs);
    if (hit != null) return { body: hit, cached: true };
  }
  const res = await httpGet(url, opts);
  if (!res.ok) return { res, cached: false };
  const body = await res.text();
  if (!opts.noCache) cacheSet(key, body);
  return { body, cached: false };
}
async function cachedJson(url, opts = {}) {
  const r = await cachedText(url, opts);
  if (r.res) return r;
  try { return { json: JSON.parse(r.body), cached: r.cached }; }
  catch { return { res: { ok: false, status: 0 }, cached: false }; }
}
function resetHttpCache() {
  try { fs.unlinkSync(cachePath()); } catch {}
  return true;
}

module.exports = {
  DEFAULT_UA, DEFAULT_TIMEOUT_MS, DEFAULT_TTL_MS, CACHE_MAX_ENTRIES,
  httpGet, cachedText, cachedJson, resetHttpCache, cachePath, hostOf, sleep,
};
