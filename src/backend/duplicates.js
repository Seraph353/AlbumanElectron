'use strict';
// Duplicate / quality / completeness planner (C02) — port of
// Musicsort's dedupe_by_track_id/quality_score/compute_album_completeness,
// report-only: no moves, no writes. Same-audio groups come from the
// FLAC STREAMINFO MD5 (read from the flaccheck cache — no re-probing)
// and from MusicBrainz track ids; weaker "possible duplicate" hints
// group equal title+artist with near-equal durations across albums.
const fs = require('fs');
const path = require('path');
const { log } = require('./util');
const tags = require('./tags');
const flaccache = require('./flaccache');
const library = require('./library');
const jobs = require('./jobs');

const FORMAT_RANK = { '.flac': 4, '.wav': 3, '.m4a': 2, '.aac': 2, '.ogg': 2, '.opus': 2, '.mp3': 1, '.wma': 1 };
const DURATION_TOLERANCE_S = 2;

// Musicsort's quality_score, adapted: format tier, then size, then the
// cached streaminfo quality (sample rate/depth/channels) when available.
function qualityScore(t, cached) {
  const ext = path.extname(String(t.path)).toLowerCase();
  let size = null;
  try { size = fs.statSync(String(t.path)).size; } catch {}
  const fmt = FORMAT_RANK[ext] || 0;
  let samples = 0;
  if (cached && cached.audio) {
    samples += (cached.audio.sample_rate || 0) > 44100 ? 1 : 0;
    samples += (cached.audio.bit_depth || 0) > 16 ? 1 : 0;
    samples += (cached.audio.channels || 0) >= 2 ? 1 : 0;
  }
  return { format: fmt, size: size || 0, samples, ext };
}
function betterQuality(a, b) {
  if (a.format !== b.format) return a.format > b.format ? a : b;
  if (a.samples !== b.samples) return a.samples > b.samples ? a : b;
  return a.size >= b.size ? a : b;
}

// Track facts used for grouping. The FLAC cache is only read when the
// entry is still fresh (size+mtime validated via cacheHit) — no new
// probing happens here.
function trackKey(t, cache) {
  const info = t.tags;
  if (info && info.backend) {
    const mbid = tags.tagText(info, 'musicbrainz_trackid');
    if (mbid) return { strong: `mbid:${mbid}`, weak: null, cached: null };
  }
  const cached = flaccache.cacheHit(cache, t.path, false, false);
  const report = cached;
  const md5 = report && report.metadata && report.metadata.md5;
  if (report && report.metadata && report.metadata.md5 && report.metadata.md5 !== '00000000000000000000000000000000') {
    return { strong: `flacmd5:${md5}`, weak: null, cached: report };
  }
  // weak hint: same normalised artist+title, similar duration
  const title = String(t.title || '').toLowerCase().replace(/\s*\(.*?\)\s*/g, '').trim();
  const artist = String(t.artist || '').toLowerCase().trim();
  if (title && artist && t.duration != null) {
    return { strong: null, weak: `${artist}|${title}|${Math.floor(Number(t.duration) / DURATION_TOLERANCE_S)}`, cached: report || null };
  }
  return { strong: null, weak: null, cached: report || null };
}

async function scanDuplicates(artists, root, { job, emit } = {}) {
  const cache = flaccache.loadCheckCache(root);
  const all = [];
  for (const a of (artists || [])) {
    for (const b of (a.albums || [])) {
      for (const t of (b.tracks || [])) all.push({ track: t, artist: a.name, album: b.name });
    }
  }
  const strong = new Map(); // key -> entries
  const weak = new Map();
  const facts = new Map(); // path -> quality/cached facts
  await jobs.runItems(all, async ({ track, artist, album }) => {
    const k = trackKey(track, cache);
    const entry = { track, artist, album };
    if (k.strong) {
      if (!strong.has(k.strong)) strong.set(k.strong, []);
      strong.get(k.strong).push(entry);
    } else if (k.weak) {
      if (!weak.has(k.weak)) weak.set(k.weak, []);
      weak.get(k.weak).push(entry);
    }
    facts.set(String(track.path), qualityScore(track, k.cached));
  }, { job, emit, onItem: (x) => path.basename(String(x.track.path)) });

  // Same-audio groups: two or more *different albums* (within the same
  // artist or across artists) — copies inside one album folder are not
  // reported.
  const groups = [];
  for (const [key, entries] of [...strong.entries(), ...weak.entries()]) {
    const albums = new Set(entries.map(e => `${e.artist}/${e.album}`));
    if (entries.length < 2 || albums.size < 2) continue;
    const kind = key.startsWith('mbid:') ? 'same-mbid'
      : key.startsWith('flacmd5:') ? 'same-audio' : 'possible-duplicate';
    const ranked = entries
      .map(e => ({ ...e, quality: facts.get(String(e.track.path)) }))
      .sort((a, b) => (betterQuality(a.quality, b.quality) === a.quality ? -1 : 1));
    groups.push({ kind, count: entries.length, tracks: ranked.map(e => ({
      path: String(e.track.path), title: e.track.title, artist: e.artist, album: e.album,
      format: e.quality.ext.replace('.', ''), size: e.quality.size,
      best: e === ranked[0],
    })) });
  }
  groups.sort((a, b) => b.count - a.count);

  // Album completeness (Musicsort's is_complete_album): continuous 1..N
  const albums = [];
  for (const a of (artists || [])) {
    for (const b of (a.albums || [])) {
      const nums = [];
      for (const t of (b.tracks || [])) {
        const tn = parseNum(t);
        if (tn != null) nums.push(tn);
      }
      nums.sort((x, y) => x - y);
      const missing = [];
      for (let i = 1; i <= nums.length; i++) if (!nums.includes(i)) missing.push(i);
      const incompleteTags = (b.tracks || []).filter(t => {
        const info = t.tags;
        return !info || !info.backend || tags.tagMissing(info).length;
      }).length;
      albums.push({
        artist: a.name, album: b.name, folder: b.folder,
        tracks: (b.tracks || []).length,
        numbered: nums.length,
        gaps: missing,
        complete: nums.length === (b.tracks || []).length && missing.length === 0 && nums.length > 0,
        incomplete_tags: incompleteTags,
      });
    }
  }
  albums.sort((a, b) => (a.complete === b.complete ? 0 : a.complete ? 1 : -1));
  return { groups, albums, counts: { groups: groups.length, same_audio: groups.filter(g => g.kind === 'same-audio').length, possible: groups.filter(g => g.kind === 'possible-duplicate').length, incomplete_albums: albums.filter(x => !x.complete).length } };
}
function parseNum(t) {
  const info = t.tags;
  const tn = info && info.backend ? String((info.values.tracknumber || [])[0] || '').split('/')[0].trim() : '';
  const n = parseInt(tn, 10);
  if (Number.isFinite(n)) return n;
  return t.index_num != null ? t.index_num : null;
}

module.exports = { scanDuplicates, qualityScore, trackKey, parseNum, betterQuality };
