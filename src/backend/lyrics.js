'use strict';
// Lyrics — port of albuman/lyrics.py (BACKEND.md §6).
const fs = require('fs');
const path = require('path');
const { appdataBase, log } = require('./util');
const sources = require('./sources');
const tags = require('./tags');
const http = require('./http');

const LRCLIB_BASE = 'https://lrclib.net';
const LRCLIB_UA = 'Albuman/1.0 (https://github.com/local/albuman)';
const GENIUS_BASE = 'https://genius.com';
const GENIUS_SEARCH = 'https://genius.com/api/search/multi';
const BROWSER_UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36';

const SYNC_LINE_RE = /^\s*(?:\[\d{1,2}:\d{2}(?:[.,]\d{1,3})?\])+/;
function isSynced(text) {
  for (const line of String(text || '').split('\n')) {
    if (!SYNC_LINE_RE.test(line)) continue;
    const body = line.replace(/^\s*(?:\[\d{1,2}:\d{2}(?:[.,]\d{1,3})?\])+/g, '').trim();
    if (body) return true;
  }
  return false;
}
function toPlain(text) {
  const out = [];
  for (const raw of String(text || '').split('\n')) {
    const line = raw.trim();
    if (!line) continue;
    if (line.startsWith('[')) {
      const body = line.replace(/^(?:\[\d{1,2}:\d{2}(?:[.,]\d{1,3})?\])+/g, '').trim();
      if (!body) continue;
      out.push(body);
    } else out.push(line);
  }
  return out.join('\n');
}
function readLrc(p) {
  try { return fs.readFileSync(String(p), 'utf8'); } catch { return null; }
}
function writeLrc(p, text) {
  try { fs.writeFileSync(String(p), String(text == null ? '' : text), 'utf8'); return true; }
  catch (e) { log('Albuman.Lyrics', 'warn', `lrc write failed ${p}: ${e.message}`); return false; }
}

// ---- embedded ↔ sidecar round-trip (C07) ----
// The missing "tags → .lrc" direction of the Python original's Lyrics-in-Tags
// action, plus a sync-quality check. The sidecar path always comes from
// library.lrcPathFor() — never re-derived here or in the renderer (B10).
const TIMESTAMP_RE = /\[(\d{1,3}):(\d{2})(?:[.,](\d{1,3}))?\]/g;
// Highest LRC timestamp in the text, in ms (null when none)
function maxLrcTimestampMs(text) {
  let max = null;
  for (const m of String(text || '').matchAll(TIMESTAMP_RE)) {
    const frac = m[3] ? Number(`0.${m[3]}`) * 1000 : 0;
    const ms = Number(m[1]) * 60000 + Number(m[2]) * 1000 + frac;
    if (max == null || ms > max) max = ms;
  }
  return max;
}
// Sync-drift check (Q10): synced lyrics that run more than 5s past the
// audio duration suggest a mistimed offset (lead-in/out slack allowed).
const OVERRUN_TOLERANCE_MS = 5000;
function overrunMs(text, durationSec) {
  if (durationSec == null) return null;
  const max = maxLrcTimestampMs(text);
  if (max == null) return null;
  return Math.round(max - Number(durationSec) * 1000);
}

async function embeddedLyricsInfo(filePath) {
  const info = await tags.readInfo(filePath);
  const text = (info && info.lyrics != null) ? String(info.lyrics) : null;
  const has = !!(text && text.trim());
  const base = {
    ok: !!(info && info.backend),
    backend: info ? info.backend : null,
    hasLyrics: has, text: has ? text : null,
    synced: !!(info && info.lyrics_synced),
    duration: info ? info.duration : null,
    error: info ? info.error : null,
  };
  if (!has) return base;
  const overrun = overrunMs(text, base.duration);
  return { ...base, overrun_ms: overrun, drift: overrun != null && overrun > OVERRUN_TOLERANCE_MS };
}

// Preview what an export would do. Never writes.
async function planEmbeddedExport(filePath) {
  const emb = await embeddedLyricsInfo(filePath);
  const lrcPath = require('./library').lrcPathFor(filePath);
  const existing = readLrc(lrcPath);
  const existingTrimmed = (existing && existing.trim()) || '';
  const embTrimmed = (emb.text && emb.text.trim()) || '';
  const plan = {
    ok: emb.ok, backend: emb.backend, hasLyrics: emb.hasLyrics,
    synced: emb.synced, overrun_ms: emb.overrun_ms ?? null, drift: !!emb.drift,
    error: emb.error || null, lrcPath, text: emb.text || null,
    sidecarExists: !!existingTrimmed,
    sidecarSynced: existingTrimmed ? isSynced(existingTrimmed) : null,
    identical: !!existingTrimmed && existingTrimmed === embTrimmed,
    needsOverwrite: false,
    blocked: null,
  };
  if (!emb.ok) plan.blocked = plan.error || 'file is not taggable';
  else if (!emb.hasLyrics) plan.blocked = 'no embedded lyrics';
  else if (plan.identical) plan.blocked = 'sidecar already matches the embedded lyrics';
  else if (plan.sidecarExists && plan.sidecarSynced && !emb.synced)
    plan.blocked = 'sidecar is synced but the embedded lyrics are plain — refusing to downgrade';
  else plan.needsOverwrite = !!plan.sidecarExists;
  return plan;
}

// Perform the export previewed by planEmbeddedExport. overwrite=true is
// required when a differing sidecar already exists (the renderer confirms).
async function exportEmbeddedToLrc(filePath, { overwrite = false } = {}) {
  const plan = await planEmbeddedExport(filePath);
  if (plan.blocked) return { ok: false, reason: plan.blocked, lrcPath: plan.lrcPath, wrote: false };
  if (plan.needsOverwrite && !overwrite) {
    return { ok: false, reason: 'sidecar exists and differs; overwrite not confirmed', lrcPath: plan.lrcPath, wrote: false };
  }
  const ok = writeLrc(plan.lrcPath, plan.text.trim() + '\n');
  return { ok, reason: ok ? 'ok' : 'sidecar write failed', lrcPath: plan.lrcPath, wrote: ok, synced: plan.synced };
}

// ---- instrumental DB ----
function instrPath() { return path.join(appdataBase(), 'instrumentals.json'); }
function loadInstrDb() {
  try {
    const d = JSON.parse(fs.readFileSync(instrPath(), 'utf8') || '{}');
    if (d && typeof d === 'object' && d.entries && typeof d.entries === 'object') return d;
  } catch {}
  return { entries: {} };
}
function saveInstrDb(db) {
  try { fs.writeFileSync(instrPath(), JSON.stringify(db, null, 2), 'utf8'); } catch {}
}
function instrumentalKey(title, artist) {
  const t = String(title == null ? '' : title).trim().toLowerCase();
  const a = String(artist == null ? '' : artist).trim().toLowerCase();
  if (!t || !a) return null;
  return `${a}|${t}`;
}
function instrumentalSet() { return new Set(Object.keys(loadInstrDb().entries || {})); }
function isInstrumental(title, artist) {
  const k = instrumentalKey(title, artist);
  return !!(k && loadInstrDb().entries[k]);
}
function markInstrumental(title, artist) {
  const k = instrumentalKey(title, artist);
  if (!k) return false;
  const db = loadInstrDb();
  if (db.entries[k]) return false;
  db.entries[k] = { title, artist };
  saveInstrDb(db);
  return true;
}
function unmarkInstrumental(title, artist) {
  const k = instrumentalKey(title, artist);
  if (!k) return false;
  const db = loadInstrDb();
  if (!db.entries[k]) return false;
  delete db.entries[k];
  saveInstrDb(db);
  return true;
}

// ---- HTTP ----
// Fetches go through the shared wrapper (C10): timeouts, per-host rate
// limiting with Retry-After retry, and a persistent query→result cache
// (24 h TTL) so repeated lyric/art lookups don't re-hit the APIs.
const sleep = (ms) => new Promise(r => setTimeout(r, ms));

function lrclibQueryUrl(base, title, artist, album) {
  const q = new URLSearchParams({ track_name: title || '', artist_name: artist || '' });
  if (album) q.set('album_name', album);
  return `${base.replace(/\/+$/, '')}/api/search?${q.toString()}`;
}

// ---- LRCLib ----
// Fetch hardening (C06, port of LyricMan fetch_lrc.py): LRC header
// parsing (offset compensation), candidate scoring that skips
// karaoke/cover/tribute versions, and preference for synced results.
// Retries/backoff and caching live in the shared http wrapper (C10).
const LRC_HEADER_RE = /^\s*\[([a-z]{2,8}):([^\]]*)\]\s*$/i;
function parseLrcHeaders(text) {
  const out = {};
  for (const raw of String(text || '').split('\n')) {
    const m = LRC_HEADER_RE.exec(raw);
    if (!m) continue;
    const key = m[1].toLowerCase(), val = m[2].trim();
    if (key === 'offset') {
      // [+/-]milliseconds — positive shifts lyrics earlier in most tools
      const n = Number(val);
      if (Number.isFinite(n)) out.offset = Math.round(n);
    } else if (['ti', 'ar', 'al', 'length', 'by', 'tool', 're'].includes(key)) {
      out[key] = val;
    }
  }
  return out;
}
const TS_GROUP_RE = /\[(\d{1,3}):(\d{2})(?:[.,](\d{1,3}))?\]/g;
// Shift every timestamp by deltaMs (positive = later). Rewrites each
// stamp as [M:SS.xxx]; lines without stamps are untouched.
function shiftLrc(text, deltaMs) {
  if (!Number.isFinite(deltaMs) || deltaMs === 0) return String(text || '');
  return String(text || '').split('\n').map((line) => {
    if (!line.includes('[')) return line;
    return line.replace(TS_GROUP_RE, (m, mm, ss, frac) => {
      const ms = Number(mm) * 60000 + Number(ss) * 1000 + (frac ? Number(`0.${frac}`) * 1000 : 0);
      const next = Math.max(0, Math.round(ms + deltaMs));
      const M = Math.floor(next / 60000);
      const S = Math.floor((next % 60000) / 1000);
      const F = String(next % 1000).padStart(3, '0');
      return `[${M}:${String(S).padStart(2, '0')}.${F}]`;
    });
  }).join('\n');
}
// Score a LRCLib search candidate (higher is better). Hard-skips
// karaoke/cover/tribute versions (null) unless everything is one.
function scoreLrclibCandidate(c, meta) {
  const name = String((c && c.trackName) || '').toLowerCase();
  const badVersion = /(karaoke|\bcover\b|tribute|made famous by|version)/.test(name) && !/(remaster)/.test(name);
  const synced = (c.syncedLyrics && String(c.syncedLyrics).trim()) ? 1 : 0;
  const title = String((meta && meta.title) || '').toLowerCase().trim();
  const artist = String((meta && meta.artist) || '').toLowerCase().trim();
  const tm = (c.trackName && title && String(c.trackName).toLowerCase() === title) ? 1 : 0;
  const am = (c.artistName && artist && String(c.artistName).toLowerCase() === artist) ? 1 : 0;
  let dm = 0;
  if (c.duration != null && meta && meta.duration != null) {
    if (Math.abs(Number(c.duration) - Number(meta.duration)) <= 2) dm = 1;
  }
  return { synced, score: synced * 2 + tm + am + dm, badVersion };
}

function normaliseSyncedLrc(text) {
  let t = String(text || '');
  const h = parseLrcHeaders(t);
  if (h.offset) {
    // an offset header says the stamps sit `offset` ms off; compensate
    t = shiftLrc(t, -h.offset);
    t = t.split('\n').filter((l) => !/^\s*\[offset:[^\]]*\]\s*$/i.test(l)).join('\n');
  }
  return t;
}

async function lrclibExact(base, meta) {
  const { title, artist, album, duration } = meta || {};
  if (!title || !artist || !album || duration == null) return null;
  const url = `${base.replace(/\/+$/, '')}/api/get?track_name=${encodeURIComponent(title)}&artist_name=${encodeURIComponent(artist)}&album_name=${encodeURIComponent(album)}&duration=${encodeURIComponent(String(duration))}`;
  try {
    const r = await http.cachedJson(url, { headers: { 'User-Agent': LRCLIB_UA } });
    if (r.res) {
      if (r.res.status === 404) return null;
      log('Albuman.Lyrics', 'warn', `lrclib exact ${r.res.status}`);
      return null;
    }
    const j = r.json;
    if (!j || typeof j !== 'object' || Array.isArray(j)) return null;
    return mapLrclib(j, base, meta);
  } catch (e) { log('Albuman.Lyrics', 'warn', `lrclib exact failed: ${e.message}`); return null; }
}
async function lrclibSearch(base, meta) {
  const { title, artist, album } = meta || {};
  const q = new URLSearchParams();
  if (title) q.set('track_name', title);
  if (artist) q.set('artist_name', artist);
  if (album) q.set('album_name', album);
  const url = `${base.replace(/\/+$/, '')}/api/search?${q.toString()}`;
  try {
    const r = await http.cachedJson(url, { headers: { 'User-Agent': LRCLIB_UA } });
    if (r.res) {
      if (r.res.status === 404) return null;
      log('Albuman.Lyrics', 'warn', `lrclib search ${r.res.status}`);
      return null;
    }
    const j = r.json;
    if (!Array.isArray(j) || !j.length) return null;
    const scored = j.map((c) => ({ c, ...scoreLrclibCandidate(c, meta) }));
    const clean = scored.filter((s) => !s.badVersion);
    const pool = clean.length ? clean : scored;
    pool.sort((a, b) => (b.synced - a.synced) || (b.score - a.score));
    const best = pool[0] && pool[0].c;
    if (!best) return null;
    return mapLrclib(best, base, meta);
  } catch (e) { log('Albuman.Lyrics', 'warn', `lrclib search failed: ${e.message}`); return null; }
}
function mapLrclib(obj, base, meta) {
  if (obj.instrumental) {
    const t = obj.trackName || (meta && meta.title) || '';
    const a = obj.artistName || (meta && meta.artist) || '';
    try { markInstrumental(t, a); } catch {}
    return { text: '', status: 'instrumental', source: 'lrclib', url: lrclibQueryUrl(base, meta.title, meta.artist, meta.album) };
  }
  const synced = obj.syncedLyrics != null ? normaliseSyncedLrc(String(obj.syncedLyrics)) : '';
  const plain = obj.plainLyrics != null ? String(obj.plainLyrics) : '';
  const text = synced.trim() ? synced : (plain.trim() ? plain : '');
  if (!text.trim()) return null;
  return { text, status: 'ok', source: 'lrclib', url: lrclibQueryUrl(base, meta.title, meta.artist, meta.album) };
}

// ---- Genius ----
function cleanTitle(t) {
  let s = String(t || '');
  s = s.replace(/\s*\([^)]*\)/g, '');
  s = s.replace(/\s*\[[^\]]*\]/g, '');
  s = s.replace(/\s+feat\.?\s+.*$/i, '');
  return s.trim();
}
function normToken(s) { return String(s || '').toLowerCase().replace(/[^a-z0-9]+/g, ''); }
// cheap similarity ~ difflib ratio via bigrams
function similarity(a, b) {
  if (a === b) return 1;
  if (!a || !b) return 0;
  const bigrams = (s) => {
    const m = new Map();
    for (let i = 0; i + 1 < s.length; i++) {
      const g = s.slice(i, i + 2);
      m.set(g, (m.get(g) || 0) + 1);
    }
    return m;
  };
  const ma = bigrams(a), mb = bigrams(b);
  let inter = 0;
  for (const [g, n] of ma) inter += Math.min(n, mb.get(g) || 0);
  return (2 * inter) / (a.length + b.length - 2 || 1);
}
async function geniusLookup(meta) {
  const title = cleanTitle(meta.title) || String(meta.title || '');
  const q = `${meta.artist || ''} ${title}`.trim();
  if (!q) return null;
  await sleep(500);
  try {
    const r = await http.cachedJson(`${GENIUS_SEARCH}?q=${encodeURIComponent(q)}`,
      { headers: { 'User-Agent': BROWSER_UA, 'Accept-Language': 'en-US,en;q=0.9' } });
    if (r.res) {
      const st = r.res.status || 0;
      if ([401, 403, 429].includes(st)) { log('Albuman.Lyrics', 'warn', `genius blocked ${st}`); return null; }
      return null;
    }
    const j = r.json;
    const sections = (j && j.response && j.response.sections) || [];
    const wantA = normToken(meta.artist || '');
    const wantT = normToken(cleanTitle(meta.title) || meta.title || '');
    let best = null, bestScore = -1;
    for (const sec of sections) {
      for (const hit of (sec.hits || [])) {
        const r = hit.result || hit;
        if (!r || !r.path) continue;
        if (r._type && r._type !== 'song') continue;
        if (r.instrumental) continue;
        if (r.lyrics_state != null && r.lyrics_state !== 'complete') continue;
        const hitA = normToken((r.primary_artist && r.primary_artist.name) || '');
        const hitT = normToken(cleanTitle(r.title) || r.title || '');
        const scorePart = (want, got) => {
          if (!got) return 0;
          if (!want) return 1;
          if (want === got) return 3;
          if (want.includes(got) || got.includes(want)) return 2;
          return similarity(want, got) >= 0.6 ? 1 : 0;
        };
        let a = scorePart(wantA, hitA);
        let t = scorePart(wantT, hitT);
        if (a === 0 && wantA) continue;
        if (t === 0 && wantT) continue;
        const total = a * 10 + t;
        if (total > bestScore) { bestScore = total; best = r; }
      }
    }
    if (!best || bestScore < 0) return null;
    return await geniusScrape(best.path, meta);
  } catch (e) { log('Albuman.Lyrics', 'warn', `genius search failed: ${e.message}`); return null; }
}
async function geniusScrape(pathSuffix, meta) {
  await sleep(500);
  try {
    const r = await http.cachedText(`${GENIUS_BASE}${pathSuffix}`,
      { headers: { 'User-Agent': BROWSER_UA, 'Accept-Language': 'en-US,en;q=0.9' } });
    if (r.res || !r.body) return null;
    const html = r.body;
    // find div[data-lyrics-container="true"] blocks (no bs4; regex-based)
    const blocks = [...html.matchAll(/<div[^>]*data-lyrics-container="true"[^>]*>([\s\S]*?)<\/div>\s*<\/div>/gi)];
    const rawBlocks = blocks.length ? blocks.map(b => b[1])
      : [...html.matchAll(/<div[^>]*data-lyrics-container="true"[^>]*>([\s\S]*?)<\/div>/gi)].map(b => b[1]);
    if (!rawBlocks.length) return null;
    const lines = [];
    for (let b of rawBlocks) {
      b = b.replace(/<div[^>]*LyricsHeader[^>]*>[\s\S]*?<\/div>/i, '');
      b = b.replace(/<br\s*\/?>/gi, '\n');
      b = b.replace(/<\/p>/gi, '\n');
      b = b.replace(/<[^>]+>/g, '');
      // decode a few entities
      b = b.replace(/&amp;/g, '&').replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&lt;/g, '<').replace(/&gt;/g, '>');
      for (const ln of b.split('\n')) {
        const t = ln.trim();
        if (t) lines.push(t);
      }
    }
    const text = lines.join('\n').trim();
    if (!text) return null;
    if (looksLikeInstrumental(text)) {
      try { markInstrumental(meta.title, meta.artist); } catch {}
      return { text: '', status: 'instrumental', source: 'genius', url: `${GENIUS_BASE}${pathSuffix}` };
    }
    return { text, status: 'ok', source: 'genius', url: `${GENIUS_BASE}${pathSuffix}` };
  } catch (e) { log('Albuman.Lyrics', 'warn', `genius scrape failed: ${e.message}`); return null; }
}
function looksLikeInstrumental(text) {
  const s = String(text || '').trim().toLowerCase().replace(/[.!\s]+$/, '');
  return s === 'this song has no lyrics' || s === 'no lyrics found';
}

// ---- orchestrator ----
async function fetchLyricsText(meta, allowScraping = true) {
  const title = String((meta && meta.title) || '').trim();
  const artist = String((meta && meta.artist) || '').trim();
  if (!title || !artist) return { text: '', status: 'not-found', source: null, url: null };
  if (isInstrumental(title, artist)) return { text: '', status: 'instrumental', source: null, url: null };
  const specs = sources.resolveSources('lyrics_sources');
  for (const spec of specs) {
    try {
      if (spec.type === 'lrclib') {
        let r = await lrclibExact(LRCLIB_BASE, meta);
        if (!r) r = await lrclibSearch(LRCLIB_BASE, meta);
        if (r) {
          // attach query url already in map; ensure url present
          return r;
        }
      } else if (spec.type === 'lyrics_lrclib') {
        const base = (spec.base_url || '').trim();
        if (!base || !/^https?:\/\//i.test(base)) continue;
        const label = spec.name || 'custom';
        let r = await lrclibExact(base, meta);
        if (!r) r = await lrclibSearch(base, meta);
        if (r) return { ...r, source: label };
      } else if (spec.type === 'genius') {
        if (!allowScraping) continue;
        const r = await geniusLookup(meta);
        if (r) return r;
      }
    } catch (e) { log('Albuman.Lyrics', 'warn', `source ${spec.type} failed: ${e.message}`); }
  }
  return { text: '', status: 'not-found', source: null, url: null };
}

module.exports = {
  LRCLIB_BASE, GENIUS_BASE,
  isSynced, toPlain, readLrc, writeLrc,
  maxLrcTimestampMs, overrunMs, embeddedLyricsInfo, planEmbeddedExport, exportEmbeddedToLrc,
  parseLrcHeaders, shiftLrc, scoreLrclibCandidate, normaliseSyncedLrc,
  instrumentalKey, instrumentalSet, isInstrumental, markInstrumental, unmarkInstrumental,
  fetchLyricsText, cleanTitle, looksLikeInstrumental,
};
